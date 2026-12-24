// What scripts/upgrade/old-tests.ts decides, apart from running anything.

// By migration, the old version's tests that can't pass once it has run. They
// count only while the old version is one from before that migration. Those under
// "*" hold the code against the list of tables, which any new table changes.
export type Exceptions = Record<string, Array<{ file: string; test?: string; why: string }>>;

export type VitestReport = {
  numPassedTests: number;
  testResults: Array<{
    name: string;
    status: string;
    message?: string;
    assertionResults: Array<{ fullName: string; status: string }>;
  }>;
};

export function newMigrations(before: readonly string[], after: readonly string[]): string[] {
  const known = new Set(before);
  const missing = before.filter((tag) => !after.includes(tag));
  if (missing.length)
    throw new Error(`the new version lacks migrations of the old one: ${missing.join(", ")}`);
  return after.filter((tag) => !known.has(tag));
}

export function unexplained(
  report: VitestReport,
  exceptions: Exceptions,
  added: readonly string[],
  nameOf: (file: string) => string,
): { failed: string[]; excused: Array<{ test: string; why: string }> } {
  const allowed = ["*", ...added].flatMap((tag) => exceptions[tag] ?? []);
  const failed: string[] = [];
  const excused: Array<{ test: string; why: string }> = [];
  for (const file of report.testResults) {
    const name = nameOf(file.name);
    const bad = file.assertionResults.filter((a) => a.status === "failed").map((a) => a.fullName);
    // A file that failed before, or beside, its tests: undefined names the file.
    const what: Array<string | undefined> = bad.length || file.status !== "failed" ? bad : [undefined];
    for (const test of what) {
      const title = test === undefined ? name : `${name}: ${test}`;
      const reason = allowed.find((a) => a.file === name && (a.test === undefined || a.test === test));
      if (reason) excused.push({ test: title, why: reason.why });
      else failed.push(title);
    }
  }
  return { failed, excused };
}
