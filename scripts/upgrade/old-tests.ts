// Runs the previous version's own tests on a database that has the new
// version's migrations: what the old copy of the server meets while the new one
// takes over, and after going back. A failure is a change the old version
// can't live with.
//
//   tsx scripts/upgrade/old-tests.ts <old checkout> <new checkout> [--shard 1/4] [test file...]
//
// The old checkout has its packages installed (`npm ci`). A test that must fail
// is named in exceptions.json with the reason. docs/operations/upgrading.md
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Exceptions, newMigrations, unexplained, type VitestReport } from "./compare.js";
import type { Notes } from "./reporter.js";

const args = process.argv.slice(2);
const at = args.indexOf("--shard");
const shard = at < 0 ? undefined : args.splice(at, 2)[1];
const [oldDir, newDir] = args.splice(0, 2).map((d) => resolve(d));
if (!oldDir || !newDir)
  throw new Error("usage: tsx scripts/upgrade/old-tests.ts <old checkout> <new checkout>");

const journal = (dir: string) =>
  (
    JSON.parse(readFileSync(join(dir, "src/drizzle/meta/_journal.json"), "utf8")) as {
      entries: Array<{ tag: string }>;
    }
  ).entries.map((e) => e.tag);

const added = newMigrations(journal(oldDir), journal(newDir));
if (!added.length) {
  console.log("no new migrations: the old version meets the database it knows");
  process.exit(0);
}
console.log(`the old version's tests on a database with ${added.join(", ")}`);

const folder = mkdtempSync(join(tmpdir(), "old-tests-"));
const report = join(folder, "report.json");
const notes = join(folder, "notes.json");
const run = spawnSync(
  "npx",
  [
    "vitest",
    "run",
    ...(args.length ? args : ["test/integration", "test/idp"]),
    // These apply the old migrations step by step.
    ...["--exclude", "**/migration.*.test.ts"],
    ...["--retry", "1", "--reporter", "default", "--reporter", "json", `--outputFile.json=${report}`],
    ...["--reporter", fileURLToPath(new URL("reporter.ts", import.meta.url))],
    ...(shard ? ["--shard", shard] : []),
  ],
  {
    cwd: oldDir,
    stdio: "inherit",
    env: { ...process.env, MIGRATIONS_DIR: join(newDir, "src/drizzle"), UPGRADE_NOTES: notes },
  },
);

const exceptions = JSON.parse(
  readFileSync(new URL("exceptions.json", import.meta.url), "utf8"),
) as Exceptions;
const result = JSON.parse(readFileSync(report, "utf8")) as VitestReport;
const { failed, excused } = unexplained(result, exceptions, added, (file) => relative(oldDir, file));
for (const { test, why } of excused) console.log(`expected to fail: ${test}\n  ${why}`);
if (failed.length) {
  console.error(`\nThe old version can't live with these migrations (docs/operations/upgrading.md):`);
  for (const test of failed) console.error(`  ${test}`);
  process.exit(1);
}
// What the report leaves out.
const { outside, retried } = JSON.parse(readFileSync(notes, "utf8")) as Notes;
for (const test of retried) console.log(`passed only when tried again: ${test}`);
if (outside.length) {
  console.error(`\nErrors outside any test:\n  ${outside.join("\n  ")}`);
  process.exit(1);
}
if (run.status !== 0 && !excused.length) process.exit(run.status ?? 1);
console.log(`${result.numPassedTests} tests of the old version pass`);
