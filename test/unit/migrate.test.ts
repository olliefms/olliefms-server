import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrationsFolderPath } from "../../src/db/migrate.js";

describe("migrationsFolderPath", () => {
  it("points at a directory with a drizzle journal", () => {
    const dir = migrationsFolderPath();
    expect(existsSync(join(dir, "meta", "_journal.json"))).toBe(true);
  });
});
