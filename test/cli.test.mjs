import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const project = fileURLToPath(new URL("../cli/DotnetContextMcp.Cli", import.meta.url));
const shop = fileURLToPath(new URL("./fixtures/Shop/", import.meta.url));
let dir;

const cli = async (...args) =>
  JSON.parse((await run("dotnet", ["run", "--no-build", "--project", project, "--", ...args])).stdout);

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "dotnet-context-mcp-"));
  await Promise.all([
    run("dotnet", ["build", project]),
    run("dotnet", ["restore", join(shop, "Shop.Data")]),
  ]);
});

after(() => rm(dir, { recursive: true, force: true }));

test("a .slnx solution loads", async () => {
  const { dbContexts } = await cli("list-dbcontexts", join(shop, "Shop.slnx"));
  assert.deepEqual(dbContexts.map((c) => c.name), ["ShopContext"]);
});

// Checks one migration whose Up() has one statement per line, so an issue's line number identifies its statement.
async function assertIssues(name, codes, risky, safe, designer) {
  const file = join(dir, `${name}.cs`);
  await writeFile(file, [
    "class M { void Up(MigrationBuilder b) {",
    ...risky.map(([code]) => code),
    ...safe,
    '} void Down(MigrationBuilder b) { b.DropTable("Users"); b.CreateIndex("IX", "Users", "A"); } }',
  ].join("\n"));
  if (designer) await writeFile(join(dir, `${name}.Designer.cs`), designer);

  const { issues } = await cli("analyze-migration-safety", "--migration-file", file);
  const found = issues.filter((i) => codes.includes(i.code)).map((i) => [i.line, i.code, i.severity]);
  assert.deepEqual(found, risky.map(([, code, severity], i) => [i + 2, code, severity ?? "error"]));
}

test("destructive operations are reported, and safe ones are not", async () => {
  const risky = [
    ['b.DropColumn(name: "Email", table: "Users");', "EFMS010"],
    ['b.DropTable("Users");', "EFMS011"],
    ['b.Sql("DELETE FROM Users");', "EFMS012"],
    ['b.Sql("DELETE Users");', "EFMS012"],
    ['b.Sql("DELETE FROM A\\nDELETE FROM B WHERE Id = 1");', "EFMS012"],
    ['b.Sql("DELETE FROM " + "Users -- WHERE Id = 1");', "EFMS012"],
    ['b.Sql(@"TRUNCATE TABLE Users");', "EFMS012"],
    ['b.Sql("ALTER TABLE Users DROP COLUMN Email");', "EFMS012"],
    ['b.Sql("""DROP TABLE IF EXISTS Users""");', "EFMS012"],
    ['b.Sql($"DROP TABLE {table}");', "EFMS012"],
  ];
  const safe = [
    'b.Sql("DELETE FROM Users WHERE Id = 1");',
    'b.Sql("DELETE u FROM Users u JOIN Banned x ON x.Id = u.Id");',
    'b.Sql("DROP TABLE #tmp");',
    'b.Sql("DROP TABLE IF EXISTS #tmp");',
    'b.Sql("DROP TABLE  #tmp; TRUNCATE TABLE  #tmp; DELETE  FROM  #tmp");',
    'b.Sql("DROP INDEX IX_Users");',
    'b.Sql("DROP TABLE IF EXISTS \\"Doomed\\"; CREATE TEMP TABLE \\"Doomed\\" (Id int); DROP TABLE \\"Doomed\\"");',
    'b.Sql("INSERT INTO Log VALUES (\'DROP TABLE Users\')");',
    'b.Sql("CREATE PROCEDURE Clear AS DELETE FROM Users");',
    'b.Sql("ALTER TABLE A ADD FOREIGN KEY (B) REFERENCES C (Id) ON DELETE CASCADE");',
    'b.Sql("MERGE A USING B ON A.Id = B.Id WHEN MATCHED THEN\\nDELETE\\nWHEN NOT MATCHED THEN INSERT VALUES (1);");',
  ];
  await assertIssues("Destructive", ["EFMS010", "EFMS011", "EFMS012"], risky, safe);
});

const online = '.Annotation("SqlServer:Online", true)';
const downtime = [
  ['b.CreateIndex(name: "IX", table: "Users", column: "A");', "EFMS013"],
  ['b.CreateIndex(name: "IX", table: "Users", column: "A").Annotation("SqlServer:Clustered", false);', "EFMS013"],
  ['b.Sql("CREATE UNIQUE NONCLUSTERED INDEX IX ON [dbo].[Users] (A)");', "EFMS013"],
  ['b.AddForeignKey(name: "FK", table: "Users", column: "A", principalTable: "New");', "EFMS014"],
  ['b.AddCheckConstraint("CK", "Users", "A > 0");', "EFMS014"],
  ['b.Sql("ALTER TABLE Users WITH CHECK ADD CONSTRAINT CK CHECK (A > 0)");', "EFMS014"],
  ['b.RenameColumn(name: "A", table: "Users", newName: "B");', "EFMS006"],
  ['b.RenameTable(name: "Users", newName: "People");', "EFMS006"],
  ['b.Sql("EXEC sp_rename \'Users.A\', \'B\', \'COLUMN\'");', "EFMS006"],
  ['b.Sql("ALTER TABLE Users RENAME COLUMN A TO B");', "EFMS006"],
].map(([code, id]) => [code, id, "warning"]);

test("operations that block or break a live table are reported, and safe ones are not", async () => {
  await assertIssues("Downtime", ["EFMS006", "EFMS013", "EFMS014"], downtime, [
    'b.CreateTable(name: "New", columns: t => new { Id = t.Column<int>() });',
    'b.CreateIndex(name: "IX", table: "New", column: "A");',
    'b.AddForeignKey(name: "FK", table: "New", column: "A", principalTable: "Users");',
    `b.CreateIndex(name: "IX", table: "Users", column: "A")${online};`,
    'b.CreateIndex(name: "IX", table: "Users", column: "A").Annotation("Npgsql:CreatedConcurrently", true);',
    'b.Sql("CREATE INDEX IX ON Users (A) WITH (ONLINE = ON)");',
    'b.Sql("CREATE INDEX CONCURRENTLY IX ON Users (A)");',
    'b.Sql("CREATE TABLE Raw (A int); CREATE INDEX IX ON Raw (A)");',
    'b.Sql("ALTER TABLE Users WITH NOCHECK ADD CONSTRAINT CK CHECK (A > 0)");',
    'b.Sql("ALTER TABLE Users ADD CONSTRAINT FK FOREIGN KEY (A) REFERENCES B (Id) NOT VALID");',
    'b.Sql("ALTER TABLE Users ADD CONSTRAINT DF DEFAULT 0 FOR A");',
    'b.Sql("EXEC sp_rename \'Users.IX\', \'IX2\', \'INDEX\'");',
    'b.RenameIndex(name: "IX", table: "Users", newName: "IX2");',
  ]);
});

test("lock warnings follow the database the migration is for", async () => {
  const [index, , , foreignKey] = downtime;
  await Promise.all([
    assertIssues("MySql", ["EFMS013", "EFMS014"], [foreignKey], [index[0]], "MySqlModelBuilderExtensions.X();"),
    assertIssues("Sqlite", ["EFMS013", "EFMS014"], [], [index[0], foreignKey[0]], 'b.HasColumnType("INTEGER");'),
    assertIssues("Npgsql", ["EFMS013", "EFMS014"], [index, foreignKey], [], 'b.HasColumnType("integer");'),
  ]);
});

// Two migrations from parallel branches: A adds Email, then B changes Name without knowing about Email.
async function chain(name, { type = "text", up = 'b.AlterColumn<string>(name: "Name", table: "Users");', bHas = "", snapshotHas = "Email", bContext = "Ctx" }) {
  const folder = join(dir, name);
  await mkdir(folder);
  const model = (context, ...columns) => `[DbContext(typeof(${context}))] partial class X { void Build(ModelBuilder modelBuilder) {
    modelBuilder.Entity("Shop.User", b => { ${["Name", ...columns].filter(Boolean).map((c) => `b.Property<string>("${c}").HasColumnType("${type}");`).join(" ")} b.ToTable("Users"); }); } }`;
  const migration = (body) => `class M : Migration { void Up(MigrationBuilder b) { ${body} } void Down(MigrationBuilder b) { b.Sql("SELECT 1"); } }`;
  const [a, b] = ["20250101000000_A", "20250102000000_B"].map((id) => join(folder, id));
  await Promise.all([
    writeFile(`${a}.cs`, migration('b.AddColumn<string>(name: "Email", table: "Users", nullable: true);')),
    writeFile(`${a}.Designer.cs`, model("Ctx", "Email")),
    writeFile(`${b}.cs`, migration(up)),
    writeFile(`${b}.Designer.cs`, model(bContext, bHas)),
    writeFile(join(folder, "CtxModelSnapshot.cs"), model("Ctx", snapshotHas)),
  ]);
  return Promise.all([a, b].map(async (file) => {
    const { issues } = await cli("analyze-migration-safety", "--migration-file", `${file}.cs`);
    return issues.filter((i) => i.code === "EFMS015").map((i) => i.severity).join();
  }));
}

test("migrations created on parallel branches are reported from either side", async () => {
  const cases = {
    // A lost column is an error only where the table is rebuilt from the incomplete model.
    sqliteRebuild: [{ type: "INTEGER" }, "error"],
    sqliteOther: [{ type: "INTEGER", up: 'b.AddColumn<string>(name: "Age", table: "Users", nullable: true);' }, "warning"],
    postgres: [{}, "warning"],
    knowsBoth: [{ bHas: "Email" }, ""],
    dropsIt: [{ up: 'b.DropColumn(name: "Email", table: "Users");' }, ""],
    removedOnPurpose: [{ snapshotHas: "" }, ""],
    otherContext: [{ bContext: "Other" }, ""],
  };
  await Promise.all(Object.entries(cases).map(async ([name, [options, expected]]) =>
    assert.deepEqual(await chain(name, options), [expected, expected], name)));
});
