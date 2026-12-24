import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrationsFolderPath } from "../../src/db/migrate.js";

describe("migrationsFolderPath", () => {
  it("points at a directory with a drizzle journal", () => {
    const dir = migrationsFolderPath();
    expect(existsSync(join(dir, "meta", "_journal.json"))).toBe(true);
  });
});

describe("the migrations", () => {
  // All pending ones run in one transaction, so one that waits longer for a
  // table makes every later one do so, with everybody waiting behind it.
  it("leave how long to wait for a table to the runner", () => {
    const dir = migrationsFolderPath();
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql"));
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter((f) => /lock_timeout/i.test(readFileSync(join(dir, f), "utf8")))).toEqual([]);
  });
});
