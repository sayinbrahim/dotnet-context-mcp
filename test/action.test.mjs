// Needs a built CLI: `npm run build:cli`, or DOTNET_CONTEXT_MCP_BIN pointing at an installed package.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const bin = process.env.DOTNET_CONTEXT_MCP_BIN ?? path("../bin/dotnet-context-mcp.js");
let dir;
let repo;

const git = (...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function commit(file, content) {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), content);
  git("add", "-A");
  git("commit", "-qm", file);
}

const migration = (name, up) => `public partial class ${name} : Migration
{
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        ${up}
    }
    protected override void Down(MigrationBuilder migrationBuilder) { throw new NotSupportedException(); }
}`;

function check(env = {}, cwd = repo) {
  const summary = join(dir, "summary.md");
  writeFileSync(summary, "");
  const { status, stdout } = spawnSync(process.execPath, [path("../scripts/check-migrations.mjs")], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      DOTNET_CONTEXT_MCP_BIN: bin,
      FAIL_ON: "error",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_SHA: git("rev-parse", "HEAD"),
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
  });
  return { status, stdout, summary: readFileSync(summary, "utf8") };
}

// A base branch that moved on after the pull request branched off, then GitHub's merge commit.
before(() => {
  dir = mkdtempSync(join(tmpdir(), "check-migrations-"));
  repo = join(dir, "repo");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  commit("Migrations/1_Old.cs", migration("Old", 'migrationBuilder.DropTable(name: "Old");'));
  git("switch", "-q", "-c", "pr");
  commit("Göç Dosyaları/2_New.cs", migration("Göç", 'migrationBuilder.DropColumn(name: "Email", table: "Users");'));
  commit("Göç Dosyaları/2_New.Designer.cs", migration("New", 'migrationBuilder.DropTable(name: "Designer");'));
  commit("Service.cs", 'class Service { void Up(X x) { x.DropTable("NotAMigration"); } }');
  git("switch", "-q", "main");
  commit("Migrations/3_Theirs.cs", migration("Theirs", 'migrationBuilder.DropTable(name: "Theirs");'));
  git("merge", "-q", "--no-ff", "--no-edit", "pr");
});

after(() => rmSync(dir, { recursive: true, force: true }));

test("only the pull request's own migrations are reported, on the right line", () => {
  const { status, stdout, summary } = check();
  assert.equal(status, 1);
  assert.deepEqual(stdout.match(/^::.*?::/gm), ["::error file=Göç Dosyaları/2_New.cs,line=5,title=EFMS010::"]);
  assert.match(stdout, /Checked 1 migration\(s\), found 1 issue\(s\)/);
  assert.match(summary, /EFMS010 \| Göç Dosyaları\/2\\_New\.cs:5/);
});

test("it works from a subfolder", () => {
  assert.match(check({}, join(repo, "Migrations")).stdout, /EFMS010/);
});

test("fail-on: never reports without failing", () => {
  const { status, stdout } = check({ FAIL_ON: "never" });
  assert.equal(status, 0);
  assert.match(stdout, /EFMS010/);
});

test("setups that would check the wrong files fail instead of passing", () => {
  assert.match(check({ GITHUB_EVENT_NAME: "push" }).stdout, /only runs on pull_request/);
  assert.match(check({ GITHUB_SHA: git("rev-parse", "HEAD^2") }).stdout, /without a `ref`/);
  assert.equal(check({ FAIL_ON: "high" }).status, 1);
  assert.notEqual(check({ DOTNET_CONTEXT_MCP_BIN: "missing.js" }).status, 0);

  const full = repo;
  repo = join(dir, "shallow");
  try {
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${full.replaceAll("\\", "/")}`, repo], { stdio: "ignore" });
    const { status, stdout } = check();
    assert.equal(status, 1);
    assert.match(stdout, /fetch-depth: 2/);
  } finally {
    repo = full;
  }
});
