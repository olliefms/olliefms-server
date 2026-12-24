import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as authSchema from "../../src/db/schema/auth.js";
import * as companySignInSchema from "../../src/db/schema/companySignIn.js";
import * as idpSchema from "../../src/db/schema/idp.js";

// The module boundary of docs/adr/0001-auth.md, read from the source itself:
// every import, type-only and dynamic ones included.

const ROOT = resolve(import.meta.dirname, "../..");
const SRC = join(ROOT, "src");

// The composition roots: the only files that may load src/idp, and only by a
// dynamic import that runs when OIDC_ISSUER is unset.
const COMPOSITION_ROOTS = ["src/app.ts", "src/boot.ts", "src/cli/index.ts", "src/cli/run.ts"];

// The only core files that may read the IdP's tables (src/db/schema/auth.ts):
// the schema index that assembles the database's schema, the authorization
// server's own tables (src/db/schema/idp.ts, companySignIn.ts) that reference users and sessions,
// the role-free residue that locks and signs out a built-in account in either
// mode, and a type-only list of sensitive user fields. Adding a file here is a
// design change.
const AUTH_SCHEMA_IMPORTERS = [
  "src/db/schema/index.ts",
  "src/db/schema/companySignIn.ts",
  "src/db/schema/idp.ts",
  "src/core/auth/builtinAccount.ts",
  "src/policy/sensitive.ts",
];

// What src/idp may import from outside itself: the core only through its facade,
// and infrastructure.
const IDP_MAY_IMPORT = [
  /^src\/core\/auth\/public\.ts$/,
  /^src\/db\//,
  /^src\/http\//,
  /^src\/cli\/(args|audit|errors|output|revocation|runner)\.ts$/,
  /^src\/config\.ts$/,
  /^src\/ids\.ts$/,
];

const ROLE_LITERAL = /(["'`])(owner|fleet_manager|dispatcher|driver)\1/;
const AUTH_TABLES = new Set(Object.keys(authSchema));
// The authorization server's tables: no core file reads them at all.
const IDP_TABLES = new Set([...Object.keys(idpSchema), ...Object.keys(companySignInSchema)]);

type Import = { spec: string; dynamic: boolean; names: string[] };

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "drizzle" ? [] : files(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

function importsOf(text: string): Import[] {
  const found: Import[] = [];
  const named = (body: string) =>
    (body.match(/\{([^}]*)\}/)?.[1] ?? "")
      .split(",")
      .map(
        (n) =>
          n
            .trim()
            .replace(/^type\s+/, "")
            .split(/\s+as\s+/)[0] ?? "",
      )
      .filter(Boolean);
  for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)\s+([^;]*?)\s+from\s+["']([^"']+)["']/g)) {
    found.push({ spec: m[2] as string, dynamic: false, names: named(m[1] as string) });
  }
  for (const m of text.matchAll(/(?:^|\n)\s*import\s+["']([^"']+)["']/g)) {
    found.push({ spec: m[1] as string, dynamic: false, names: [] });
  }
  for (const m of text.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)) {
    found.push({ spec: m[1] as string, dynamic: true, names: [] });
  }
  return found;
}

// A relative import as a path from the repository root, with its .ts source.
const target = (file: string, spec: string) =>
  relative(ROOT, resolve(dirname(file), spec)).replace(/\.js$/, ".ts");

const all = files(SRC).map((path) => ({
  path,
  rel: relative(ROOT, path),
  text: readFileSync(path, "utf8"),
}));
const isIdp = (rel: string) => rel.startsWith("src/idp/");
const core = all.filter((f) => !isIdp(f.rel));
const idp = all.filter((f) => isIdp(f.rel));

describe("the module boundary", () => {
  it("reads the whole source", () => {
    expect(core.length).toBeGreaterThan(60);
    expect(idp.length).toBeGreaterThan(15);
    const dynamic = core.flatMap((f) =>
      importsOf(f.text)
        .filter((i) => i.dynamic && target(f.path, i.spec).startsWith("src/idp/"))
        .map(() => f.rel),
    );
    expect(dynamic.sort()).toEqual(["src/boot.ts", "src/cli/run.ts"]);
  });

  it("keeps the core off src/idp and better-auth, except a composition root's dynamic import", () => {
    const bad: string[] = [];
    for (const f of core) {
      for (const i of importsOf(f.text)) {
        if (/^(better-auth|@better-auth\/)/.test(i.spec)) bad.push(`${f.rel}: ${i.spec}`);
        if (!i.spec.startsWith(".")) continue;
        if (!target(f.path, i.spec).startsWith("src/idp/")) continue;
        if (i.dynamic && COMPOSITION_ROOTS.includes(f.rel)) continue;
        bad.push(`${f.rel}: ${i.spec}${i.dynamic ? " (dynamic)" : ""}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("lets src/idp reach the core only through src/core/auth/public.ts", () => {
    const bad: string[] = [];
    for (const f of idp) {
      for (const i of importsOf(f.text)) {
        if (!i.spec.startsWith(".")) continue;
        const to = target(f.path, i.spec);
        if (isIdp(to) || IDP_MAY_IMPORT.some((allowed) => allowed.test(to))) continue;
        bad.push(`${f.rel}: ${to}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("lets only the listed core files read the IdP's tables", () => {
    const readers = new Set<string>();
    for (const f of core) {
      for (const i of importsOf(f.text)) {
        if (!i.spec.startsWith(".")) continue;
        const to = target(f.path, i.spec);
        if (to === "src/db/schema/auth.ts") readers.add(f.rel);
        if (to === "src/db/schema/index.ts" && i.names.some((n) => AUTH_TABLES.has(n))) readers.add(f.rel);
      }
    }
    expect([...readers].sort()).toEqual([...AUTH_SCHEMA_IMPORTERS].sort());
  });

  it("lets only the account residue touch the authorization server's tables", () => {
    const readers = new Set<string>();
    for (const f of core) {
      for (const i of importsOf(f.text)) {
        if (!i.spec.startsWith(".")) continue;
        const to = target(f.path, i.spec);
        if (to === "src/db/schema/idp.ts" || to === "src/db/schema/companySignIn.ts") readers.add(f.rel);
        if (to === "src/db/schema/index.ts" && i.names.some((n) => IDP_TABLES.has(n))) readers.add(f.rel);
      }
    }
    // builtinAccount.ts deletes a user's refresh tokens and consents when it
    // signs them out, in either mode (as it deletes their sessions).
    expect([...readers].sort()).toEqual(["src/core/auth/builtinAccount.ts", "src/db/schema/index.ts"]);
  });

  it("names no role in the core", () => {
    // src/fleet/kinds.ts spells the driver record's kind, the domain entity
    // that shares the driver role's name. src/v2import/roles.ts spells the
    // roles found in v2's data, to suggest commands with.
    const spells = new Set(["src/fleet/kinds.ts", "src/v2import/roles.ts"]);
    const bad = core.filter((f) => !spells.has(f.rel) && ROLE_LITERAL.test(f.text)).map((f) => f.rel);
    expect(bad).toEqual([]);
  });
});

// The module interface (docs/adr/0002-modules-and-tenancy.md, section 4):
// src/module-api imports nothing, and a module imports nothing of the server
// but @olliefms/module-api. Only the composition roots load a module's code.
describe("the module interface boundary", () => {
  const apiFiles = all.filter((f) => f.rel.startsWith("src/module-api/"));
  const examples = files(join(ROOT, "examples")).map((path) => ({
    path,
    rel: relative(ROOT, path),
    text: readFileSync(path, "utf8"),
  }));

  it("keeps src/module-api free of every import", () => {
    expect(apiFiles.length).toBeGreaterThan(0);
    const bad = apiFiles.flatMap((f) =>
      importsOf(f.text)
        .filter((i) => !(i.spec.startsWith("./") && target(f.path, i.spec).startsWith("src/module-api/")))
        .map((i) => `${f.rel}: ${i.spec}`),
    );
    expect(bad).toEqual([]);
  });

  it("lets a module import only @olliefms/module-api, node built-ins and its own files", () => {
    expect(examples.length).toBeGreaterThan(0);
    const bad = examples.flatMap((f) =>
      importsOf(f.text)
        .filter((i) => {
          if (i.spec === "@olliefms/module-api" || i.spec.startsWith("node:")) return false;
          if (!i.spec.startsWith(".")) return true;
          return !resolve(dirname(f.path), i.spec).startsWith(dirname(f.path));
        })
        .map((i) => `${f.rel}: ${i.spec}`),
    );
    expect(bad).toEqual([]);
  });

  it("loads module code only from src/modules/load.ts, which only the composition roots use", () => {
    const loaders = core.filter((f) =>
      importsOf(f.text).some(
        (i) => i.spec.startsWith(".") && target(f.path, i.spec) === "src/modules/load.ts",
      ),
    );
    expect(loaders.map((f) => f.rel).sort()).toEqual(["src/boot.ts", "src/cli/run.ts"]);
  });
});
