// Runs the migration safety rules on the migrations a pull request adds or changes.
// Used by action.yml.

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const { DOTNET_CONTEXT_MCP_BIN, FAIL_ON, GITHUB_EVENT_NAME, GITHUB_SHA, GITHUB_STEP_SUMMARY } = process.env;

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const escapeData = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (s) => escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
const escapeMarkdown = (s) => s.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>|]/g, "\\$&");

function fail(message) {
  console.log(`::error::${escapeData(message)}`);
  process.exit(1);
}

function changedMigrations() {
  // On pull_request, GitHub checks out a merge commit whose first parent is the base branch.
  if (GITHUB_EVENT_NAME !== "pull_request") {
    fail("This action only runs on pull_request events.");
  }
  if (git("rev-parse", "HEAD").trim() !== GITHUB_SHA) {
    fail("Check out the pull request's merge commit: use actions/checkout without a `ref`.");
  }
  try {
    git("rev-parse", "--verify", "--quiet", "HEAD^1");
  } catch {
    fail("The base branch is missing. Set `fetch-depth: 2` on actions/checkout.");
  }
  return git("diff", "--name-only", "-z", "--no-renames", "--diff-filter=AM", "HEAD^1", "HEAD", "--", "*.cs")
    .split("\0")
    .filter((file) => file && !/\.Designer\.cs$/i.test(file))
    .filter((file) => /\bclass\s+[^\s:]+\s*:\s*[^\s:,{]*Migration\b/.test(readFileSync(file, "utf8")));
}

function analyze(file) {
  const args = [DOTNET_CONTEXT_MCP_BIN, "analyze-migration-safety", "--migration-file", resolve(file)];
  return JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" })).issues;
}

if (!["error", "warning", "never"].includes(FAIL_ON)) {
  fail(`Invalid fail-on value "${FAIL_ON}". Use error, warning or never.`);
}

process.chdir(git("rev-parse", "--show-toplevel").trim());
const files = changedMigrations();
const issues = files.flatMap((file) => analyze(file).map((issue) => ({ ...issue, file })));

for (const { severity, file, line, code, message, recommendation } of issues) {
  const text = recommendation ? `${message}\n${recommendation}` : message;
  console.log(`::${severity} file=${escapeProperty(file)},line=${line},title=${code}::${escapeData(text)}`);
}

const result = `Checked ${files.length} migration(s), found ${issues.length} issue(s).`;
console.log(result);

// GitHub shows only the first 10 annotations of each kind, so the summary lists every issue.
if (GITHUB_STEP_SUMMARY) {
  const rows = issues.map(({ severity, file, line, code, message }) =>
    `| ${severity} | ${code} | ${escapeMarkdown(file)}:${line} | ${escapeMarkdown(message)} |`);
  const table = rows.length ? ["", "| Severity | Rule | Location | Issue |", "|---|---|---|---|", ...rows] : [];
  appendFileSync(GITHUB_STEP_SUMMARY, ["## EF Core migration safety", "", result, ...table, ""].join("\n"));
}

const failing = { error: ["error"], warning: ["error", "warning"], never: [] }[FAIL_ON];
if (issues.some(({ severity }) => failing.includes(severity))) process.exitCode = 1;
