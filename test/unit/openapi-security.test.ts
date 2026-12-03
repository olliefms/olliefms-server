import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { stubApp } from "../helpers/stubApp.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

type Operation = {
  security?: Array<Record<string, string[]>>;
  "x-required-scopes"?: string[];
  responses: Record<
    string,
    {
      description: string;
      headers?: Record<string, unknown>;
      content?: Record<string, { schema: { properties: Record<string, { enum?: string[] }> } }>;
    }
  >;
};
type Doc = {
  security?: unknown;
  components: { securitySchemes: Record<string, Record<string, unknown>> };
  paths: Record<string, Record<string, Operation>>;
};

const BEARER = { type: "http", scheme: "bearer", bearerFormat: "JWT" };

const committed = JSON.parse(readFileSync(join(ROOT, "openapi.json"), "utf8")) as Doc;

const operations = (doc: Doc) =>
  Object.entries(doc.paths).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([method]) => METHODS.has(method))
      .map(([method, operation]) => [`${method.toUpperCase()} ${path}`, operation] as const),
  );

const served = async (app: ReturnType<typeof buildApp>) =>
  (await (await app.request("/openapi.json")).json()) as Doc;

// External mode with nothing behind it: the document needs no database.
function externalStub(issuer: string, env: Record<string, string> = {}) {
  const config = loadConfig({
    DATABASE_URL: "postgres://u:p@h/db",
    AUTH_SECRET: "x".repeat(32),
    PUBLIC_BASE_URL: "https://fleet.example.com",
    RP_ID: "fleet.example.com",
    OIDC_ISSUER: issuer,
    RATE_LIMIT: "off",
    ...env,
  });
  return buildApp({
    db: null as never,
    config,
    version: "test",
    eventBus: { subscribe: () => () => {} } as never,
    notificationBus: { subscribe: () => () => {} } as never,
    driverProfileIdFor: async () => null,
  });
}

describe("the committed openapi.json", () => {
  it("declares the bearer scheme and the built-in identity provider, by its example issuer", () => {
    expect(committed.components.securitySchemes).toEqual({
      bearer: BEARER,
      oidc: {
        type: "openIdConnect",
        openIdConnectUrl: "https://fleet.example.com/idp/.well-known/openid-configuration",
      },
    });
    expect(committed.security).toBeUndefined();
    expect(JSON.stringify(committed)).not.toMatch(/oauth2/);
  });

  it("requires them on each protected operation and on no public one", () => {
    let protectedCount = 0;
    for (const [key, operation] of operations(committed)) {
      const scopes = operation["x-required-scopes"];
      if (scopes === undefined) {
        expect(operation.security, key).toBeUndefined();
      } else {
        protectedCount++;
        const alternatives = scopes.length === 0 ? [{ oidc: [] }] : scopes.map((s) => ({ oidc: [s] }));
        expect(operation.security, key).toEqual([{ bearer: [] }, ...alternatives]);
      }
    }
    expect(protectedCount).toBeGreaterThan(0);
    expect(committed.paths["/v1/system/version"]?.get?.security).toBeUndefined();
    expect(committed.paths["/v1/me"]?.get?.security).toEqual([{ bearer: [] }, { oidc: [] }]);
  });

  it("documents the 401 and 403 problems of each protected operation", () => {
    for (const [key, operation] of operations(committed)) {
      if (operation["x-required-scopes"] === undefined) continue;
      const unauthorized = operation.responses["401"];
      expect(unauthorized?.content, key).toHaveProperty(["application/problem+json"]);
      expect(unauthorized?.headers, key).toHaveProperty(["WWW-Authenticate"]);
      expect(operation.responses["403"]?.content, key).toHaveProperty(["application/problem+json"]);
    }
    const events = committed.paths["/v1/events"]?.get?.responses["403"];
    expect(events?.content?.["application/problem+json"]?.schema.properties).toHaveProperty("requiredScope");
    expect(events?.content?.["application/problem+json"]?.schema.properties).toHaveProperty("alsoAccepted");
    // Public operations keep only what their route declares.
    expect(committed.paths["/v1/system/version"]?.get?.responses).not.toHaveProperty("401");
    expect(committed.paths["/v1/system/version"]?.get?.responses).not.toHaveProperty("403");
  });

  it("keeps a route's own 403 and says it may be a missing scope", () => {
    const types = (path: string, method: string) =>
      committed.paths[path]?.[method]?.responses["403"]?.content?.["application/problem+json"]?.schema
        .properties.type?.enum;
    const both = [
      "https://olliefms.org/problems/forbidden",
      "https://olliefms.org/problems/insufficient_scope",
    ];
    expect(types("/v1/users/{id}/credentials/{credId}", "delete")).toEqual(both);
  });

  it("is what a built-in server serves", async () => {
    const doc = await served(stubApp());
    expect(doc.components).toEqual(committed.components);
    expect(doc.paths).toEqual(committed.paths);
  });

  it("is emitted byte for byte the same whichever mode the environment names", { timeout: 120_000 }, () => {
    const emit = (extra: Record<string, string>) => {
      const dir = mkdtempSync(join(tmpdir(), "openapi-mode-"));
      try {
        execFileSync(
          process.execPath,
          [join(ROOT, "node_modules/tsx/dist/cli.mjs"), join(ROOT, "scripts/emit-openapi.ts")],
          { cwd: dir, env: { ...process.env, ...extra }, stdio: "pipe" },
        );
        return readFileSync(join(dir, "openapi.json"), "utf8");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const builtin = emit({});
    const external = emit({
      OIDC_ISSUER: "https://id.example.com",
      API_RESOURCE: "https://api.example.com",
      CORS_ORIGINS: "https://app.example.com",
    });
    expect(external).toBe(builtin);
    const { paths, components } = JSON.parse(builtin) as Doc;
    expect(paths).toEqual(committed.paths);
    expect(components).toEqual(committed.components);
  });
});

describe("the served document in external mode", () => {
  it.each([
    ["https://id.example.com", "https://id.example.com/.well-known/openid-configuration"],
    ["https://id.example.com/", "https://id.example.com/.well-known/openid-configuration"],
    [
      "https://id.example.com/realms/fleet/",
      "https://id.example.com/realms/fleet/.well-known/openid-configuration",
    ],
  ])("names the discovery document of %s", async (issuer, url) => {
    const doc = await served(externalStub(issuer));
    expect(doc.components.securitySchemes).toEqual({
      bearer: BEARER,
      oidc: { type: "openIdConnect", openIdConnectUrl: url },
    });
  });

  it.each(["olliefms:", "fleet.test:", ""])(
    "offers each accepted scope as an alternative, prefix %j",
    async (prefix) => {
      const doc = await served(externalStub("https://id.example.com", { OIDC_SCOPE_PREFIX: prefix }));
      expect(doc.paths["/v1/events"]?.get?.security).toEqual([
        { bearer: [] },
        { oidc: [`${prefix}events:read`] },
      ]);
      expect(doc.paths["/v1/me"]?.get?.security).toEqual([{ bearer: [] }, { oidc: [] }]);
      for (const [key, operation] of operations(doc)) {
        const scopes = operation["x-required-scopes"];
        if (scopes === undefined) {
          expect(operation.security, key).toBeUndefined();
          continue;
        }
        const alternatives = scopes.length === 0 ? [{ oidc: [] }] : scopes.map((s) => ({ oidc: [s] }));
        expect(operation.security, key).toEqual([{ bearer: [] }, ...alternatives]);
      }
      expect(JSON.stringify(doc)).not.toContain('"oauth2"');
    },
  );
});
