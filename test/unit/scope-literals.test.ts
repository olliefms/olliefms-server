import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { isScope } from "../../src/core/auth/scopes.js";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const CATALOG = "core/auth/scopes.ts";
const SCOPE_SHAPE = /^[a-z0-9-]+:(read|write|delete|invoice|cancel|review|admin)(:self)?$/;

function scopeLiterals(file: string, text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) && (isScope(node.text) || SCOPE_SHAPE.test(node.text))) {
      found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest));
  return found;
}

const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .map((f) => f.split(sep).join("/"))
  .filter((f) => f.endsWith(".ts") && !f.startsWith("drizzle/"));

describe("scope literals", () => {
  it("finds catalog names, scope-shaped strings and nothing in comments", () => {
    const text = 'const a = ["users:read", `made-up:delete:self`, "node:fs"]; // "trips:read"';
    expect(scopeLiterals("sample.ts", text)).toEqual(["users:read", "made-up:delete:self"]);
    expect(files).toContain(CATALOG);
    expect(scopeLiterals(CATALOG, readFileSync(join(SRC, CATALOG), "utf8")).length).toBeGreaterThan(0);
  });

  it("are spelled only in the catalog", () => {
    const offenders = files
      .filter((f) => f !== CATALOG)
      .flatMap((f) => {
        const path = join(SRC, f);
        return scopeLiterals(f, readFileSync(path, "utf8")).map((s) => `${relative(SRC, path)}: ${s}`);
      });
    expect(offenders).toEqual([]);
  });
});
