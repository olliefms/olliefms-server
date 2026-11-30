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

describe("the committed openapi.json", () => {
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
