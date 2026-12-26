import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
    'b.Sql("INSERT INTO Log VALUES (\'DROP TABLE Users\')");',
    'b.Sql("CREATE PROCEDURE Clear AS DELETE FROM Users");',
    'b.Sql("ALTER TABLE A ADD FOREIGN KEY (B) REFERENCES C (Id) ON DELETE CASCADE");',
    'b.Sql("MERGE A USING B ON A.Id = B.Id WHEN MATCHED THEN\\nDELETE\\nWHEN NOT MATCHED THEN INSERT VALUES (1);");',
  ];
  const file = join(dir, "M.cs");
  // One statement per line, so an issue's line number identifies its statement.
  await writeFile(file, [
    "class M { void Up(MigrationBuilder b) {",
    ...risky.map(([code]) => code),
    ...safe,
    '} void Down(MigrationBuilder b) { b.DropTable("Users"); } }',
  ].join("\n"));

  const { issues } = await cli("analyze-migration-safety", "--migration-file", file);
  const found = issues
    .filter((i) => ["EFMS010", "EFMS011", "EFMS012"].includes(i.code))
    .map((i) => [i.line, i.code, i.severity]);
  assert.deepEqual(found, risky.map(([, code], i) => [i + 2, code, "error"]));
});
