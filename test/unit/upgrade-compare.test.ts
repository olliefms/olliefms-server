import { describe, expect, it } from "vitest";
import { newMigrations, unexplained, type VitestReport } from "../../scripts/upgrade/compare.js";
import exceptions from "../../scripts/upgrade/exceptions.json" with { type: "json" };

const report = (...files: VitestReport["testResults"]): VitestReport => ({
  numPassedTests: 1,
  testResults: files,
});
const same = (file: string) => file;

describe("the old version's tests on the new database", () => {
  it("finds the migrations the old version lacks, and refuses going back", () => {
    expect(newMigrations(["a", "b"], ["a", "b", "c", "d"])).toEqual(["c", "d"]);
    expect(newMigrations(["a"], ["a"])).toEqual([]);
    expect(() => newMigrations(["a", "b"], ["a"])).toThrow("lacks migrations of the old one: b");
  });

  it("excuses a named test only while its migration is among the new ones", () => {
    const failed = report({
      name: "x.test.ts",
      status: "failed",
      assertionResults: [
        { fullName: "one", status: "failed" },
        { fullName: "two", status: "failed" },
        { fullName: "three", status: "passed" },
      ],
    });
    const named = { "0103": [{ file: "x.test.ts", test: "one", why: "on purpose" }] };
    expect(unexplained(failed, named, ["0103"], same)).toEqual({
      failed: ["x.test.ts: two"],
      excused: [{ test: "x.test.ts: one", why: "on purpose" }],
    });
    expect(unexplained(failed, named, ["0104"], same).failed).toEqual(["x.test.ts: one", "x.test.ts: two"]);
  });

  it("reports a file that failed without a test to blame", () => {
    const broken = report({ name: "x.test.ts", status: "failed", assertionResults: [] });
    expect(unexplained(broken, {}, ["0103"], same).failed).toEqual(["x.test.ts"]);
  });

  it("gives a reason for every exception", () => {
    for (const list of Object.values(exceptions))
      for (const e of list) expect(e.why.length, e.file).toBeGreaterThan(20);
  });
});
