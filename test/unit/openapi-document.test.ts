import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SCOPE_PREFIX, fromWire } from "../../src/core/auth/prefix.js";
import { stubApp } from "../helpers/stubApp.js";

// Operations the registry is made to forget, as "GET /v1/me".
const hidden = vi.hoisted(() => new Set<string>());

vi.mock("../../src/policy/credentials.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/policy/credentials.js")>();
  return {
    ...actual,
    routeAuthOf: (method: string, path: string) =>
      hidden.has(`${method} ${path}`) ? undefined : actual.routeAuthOf(method, path),
  };
});

type Doc = {
  "x-scope-prefix": string;
  info: { description: string };
  paths: Record<string, Record<string, { "x-required-scopes"?: string[] }>>;
};

const served = async (app: ReturnType<typeof stubApp>) => {
  const res = await app.request("/openapi.json");
  expect(res.status).toBe(200);
  return (await res.json()) as Doc;
};

const listed = (doc: Doc) =>
  Object.values(doc.paths).flatMap((item) =>
    Object.values(item).flatMap((operation) => operation["x-required-scopes"] ?? []),
  );

const committed = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Doc;

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

describe("the served document", () => {
  it.each([DEFAULT_SCOPE_PREFIX, "fleet.test:", ""])("carries the configured prefix %j", async (prefix) => {
    const doc = await served(stubApp(prefix));
    expect(doc["x-scope-prefix"]).toBe(prefix);
    const names = listed(doc);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => fromWire(name, prefix) === null)).toEqual([]);
  });

  it("is built once, when the app is", async () => {
    const app = stubApp();
    app.openAPIRegistry.registerPath({ method: "get", path: "/v1/late", responses: {} });
    expect((await served(app)).paths).not.toHaveProperty(["/v1/late"]);
  });

  it("fails the boot, not a request, for an operation with no registry entry", () => {
    hidden.add("GET /v1/me");
    try {
      expect(() => stubApp()).toThrow(/GET \/v1\/me/);
    } finally {
      hidden.clear();
    }
  });
});

type Schema = {
  $ref?: string;
  allOf?: Schema[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean | Schema;
};

// The allOfs that refuse their own fields: one part allows no properties but
// its own, and another part has some it doesn't know. Where, and which fields.
const contradictions = (doc: object): string[] => {
  const schemas = (doc as { components?: { schemas?: Record<string, Schema> } }).components?.schemas ?? {};
  const resolve = (s: Schema): Schema =>
    s.$ref ? resolve(schemas[s.$ref.replace("#/components/schemas/", "")] ?? {}) : s;
  const fieldsOf = (s: Schema): string[] => {
    const r = resolve(s);
    return [...Object.keys(r.properties ?? {}), ...(r.allOf ?? []).flatMap(fieldsOf)];
  };
  const closed = (s: Schema): Schema[] => {
    const r = resolve(s);
    return [...(r.additionalProperties === false ? [r] : []), ...(r.allOf ?? []).flatMap(closed)];
  };
  const found: string[] = [];
  const walk = (node: unknown, at: string) => {
    if (node === null || typeof node !== "object") return;
    if ("allOf" in node && Array.isArray(node.allOf)) {
      const fields = fieldsOf(node as Schema);
      const refused = closed(node as Schema).flatMap((part) =>
        fields.filter((name) => !Object.hasOwn(part.properties ?? {}, name)),
      );
      if (refused.length) found.push(`${at}: ${[...new Set(refused)].join(", ")}`);
    }
    for (const [key, value] of Object.entries(node)) walk(value, `${at}/${key}`);
  };
  walk(doc, "#");
  return found;
};

// Request bodies that may be null, as "PUT /v1/things".
const nullBodies = (doc: unknown) => {
  type Schema = { $ref?: string; type?: string | string[]; anyOf?: Schema[]; oneOf?: Schema[] };
  type Body = { content: Record<string, { schema?: Schema }> };
  const { paths, components } = doc as {
    paths: Record<string, Record<string, { requestBody?: Body }>>;
    components: { schemas: Record<string, Schema> };
  };
  const maybeNull = (s: Schema): boolean => {
    const named = s.$ref && components.schemas[s.$ref.split("/").at(-1) as string];
    if (named) return maybeNull(named);
    return [s.type].flat().includes("null") || [...(s.anyOf ?? []), ...(s.oneOf ?? [])].some(maybeNull);
  };
  return Object.entries(paths).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([, op]) =>
        Object.values(op.requestBody?.content ?? {}).some((c) => c.schema && maybeNull(c.schema)),
      )
      .map(([method]) => `${method.toUpperCase()} ${path}`),
  );
};

describe("the committed openapi.json", () => {
  // zod's nullable() of a named schema makes the name itself nullable, wherever
  // it is used: write z.union([Named, z.null()]) instead.
  it("has no request body that may be null", () => {
    expect(nullBodies(committed(join(ROOT, "openapi.json")))).toEqual([]);
  });

  it("would notice one of those too", () => {
    const content = { "application/json": { schema: { $ref: "#/components/schemas/Terms" } } };
    const doc = {
      paths: { "/v1/terms": { put: { requestBody: { content } }, get: {} } },
      components: { schemas: { Terms: { type: ["object", "null"] } } },
    };
    expect(nullBodies(doc)).toEqual(["PUT /v1/terms"]);
  });

  // zod's extend() of a named strict object is published this way: spread its
  // shape into a new object instead.
  it("has no schema that refuses its own fields", () => {
    expect(contradictions(committed(join(ROOT, "openapi.json")))).toEqual([]);
  });

  it("would notice one", () => {
    const Base = { type: "object", properties: { a: {} }, additionalProperties: false };
    const Patch = {
      allOf: [
        { $ref: "#/components/schemas/Base" },
        { type: "object", properties: { b: {} }, additionalProperties: false },
      ],
    };
    expect(contradictions({ components: { schemas: { Base, Patch } } })).toEqual([
      "#/components/schemas/Patch: b, a",
    ]);
  });

  it("carries the default prefix and matches what a default server serves", async () => {
    const file = committed(join(ROOT, "openapi.json"));
    expect(file["x-scope-prefix"]).toBe(DEFAULT_SCOPE_PREFIX);
    const doc = await served(stubApp(DEFAULT_SCOPE_PREFIX));
    expect(file.paths).toEqual(doc.paths);
    expect(file.info.description).toBe(doc.info.description);
  });

  it("is emitted with the default prefix whatever the environment says", () => {
    const dir = mkdtempSync(join(tmpdir(), "openapi-emit-"));
    try {
      execFileSync(
        process.execPath,
        [join(ROOT, "node_modules/tsx/dist/cli.mjs"), join(ROOT, "scripts/emit-openapi.ts")],
        { cwd: dir, env: { ...process.env, OIDC_SCOPE_PREFIX: "other.api:" }, stdio: "pipe" },
      );
      const file = committed(join(dir, "openapi.json"));
      expect(file["x-scope-prefix"]).toBe(DEFAULT_SCOPE_PREFIX);
      expect(listed(file).filter((name) => !name.startsWith(DEFAULT_SCOPE_PREFIX))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
