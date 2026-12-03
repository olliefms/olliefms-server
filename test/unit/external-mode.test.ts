import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadBuiltinAccounts } from "../../src/boot.js";
import { run } from "../../src/cli/run.js";
import { loadConfig } from "../../src/config.js";

// External mode never loads the built-in identity provider or better-auth: here
// each of them throws the moment anything imports it, and the app, boot and the
// CLI still work. (Plan §7.2, single identity provider.)
const LOADED = "the built-in identity provider was loaded";
vi.mock("../../src/idp/index.js", () => {
  throw new Error(LOADED);
});
vi.mock("better-auth", () => {
  throw new Error(LOADED);
});
vi.mock("better-auth/plugins", () => {
  throw new Error(LOADED);
});
vi.mock("better-auth/adapters/drizzle", () => {
  throw new Error(LOADED);
});
vi.mock("@better-auth/core", () => {
  throw new Error(LOADED);
});

const ISSUER = "https://id.example.com";
const ENV = {
  DATABASE_URL: "postgres://u:p@127.0.0.1:9/none",
  AUTH_SECRET: "x".repeat(32),
  PUBLIC_BASE_URL: "https://fleet.example.com",
  RP_ID: "fleet.example.com",
};
const external = loadConfig({ ...ENV, OIDC_ISSUER: ISSUER, RATE_LIMIT: "off" });

// No database: nothing below reaches one.
const app = () =>
  buildApp({
    db: null as never,
    config: external,
    version: "test",
    eventBus: { subscribe: () => () => {} } as never,
    notificationBus: { subscribe: () => () => {} } as never,
    driverProfileIdFor: async () => null,
  });

async function cli(argv: string[], env: Record<string, string>) {
  const stdin = new PassThrough();
  stdin.end();
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    env,
    stdin,
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  });
  return { code, stdout, stderr };
}

describe("external mode without the built-in identity provider", () => {
  it("boot loads nothing, and built-in mode fails when the module cannot load", async () => {
    expect(await loadBuiltinAccounts(null as never, external)).toBeUndefined();
    await expect(loadBuiltinAccounts(null as never, loadConfig(ENV))).rejects.toThrow();
  });

  it("serves the app, with no /idp, no built-in route, and no idp.builtin capability", async () => {
    const a = app();
    const version = await a.request("/v1/system/version");
    expect(version.status).toBe(200);
    const { capabilities } = (await version.json()) as { capabilities: string[] };
    expect(capabilities).toEqual(["auth.device-credentials", "auth.oidc", "events.stream"]);
    expect(capabilities).not.toContain("idp.builtin");
    for (const [method, path] of [
      ["GET", "/idp"],
      ["GET", "/idp/.well-known/openid-configuration"],
      ["GET", "/.well-known/oauth-authorization-server/idp"],
      ["GET", "/idp/jwks"],
      ["GET", "/idp/oauth2/authorize"],
      ["POST", "/idp/oauth2/token"],
      ["GET", "/idp/oauth2/userinfo"],
      ["POST", "/idp/oauth2/revoke"],
      ["POST", "/idp/oauth2/register"],
      ["GET", "/idp/oauth2/end-session"],
      ["GET", "/idp/sign-in"],
      ["POST", "/v1/auth/sign-in"],
      ["POST", "/v1/auth/sign-in/username"],
      ["POST", "/v1/auth/sign-in/email"],
      ["POST", "/v1/auth/sign-out"],
      ["GET", "/v1/auth/get-session"],
      ["GET", "/v1/auth/passkey/list-user-passkeys"],
      ["POST", "/v1/auth/passkey/verify-authentication"],
      ["GET", "/v1/users/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b/credentials"],
      ["DELETE", "/v1/users/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b/credentials/c"],
    ] as const) {
      const res = await a.request(path, {
        method,
        headers: { "content-type": "application/json" },
        ...(method === "GET" ? {} : { body: "{}" }),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    const doc = (await (await a.request("/openapi.json")).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths).filter((p) => p.startsWith("/v1/auth") || p.startsWith("/idp"))).toEqual(
      [],
    );
  });

  it("answers every /v1/auth path 404 pointing at the protected-resource metadata, before reading anything", async () => {
    const a = app();
    for (const [method, path] of [
      ["POST", "/v1/auth"],
      ["GET", "/v1/auth"],
      ["POST", "/v1/auth/sign-in"],
      ["PUT", "/v1/auth/anything/deeper"],
      ["DELETE", "/v1/auth/x"],
    ] as const) {
      for (const headers of [{}, { authorization: "Bearer a.b.c" }]) {
        const res = await a.request(path, {
          method,
          headers: { ...headers, "content-type": "application/json" },
          ...(method === "GET" ? {} : { body: "x".repeat(2 * 1024 * 1024) }),
        });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(res.headers.get("www-authenticate")).toBeNull();
        expect(await res.json()).toMatchObject({
          type: "https://olliefms.org/problems/not-found",
          detail: `No route for ${method} ${path}. Sign in at the authorization server (see /.well-known/oauth-protected-resource).`,
        });
      }
    }
  });

  it("refuses the built-in commands with exit 4, and lists them as unavailable", async () => {
    const env = { ...ENV, OIDC_ISSUER: ISSUER };
    for (const argv of [
      ["create-owner", "--username", "o"],
      ["user", "list"],
      ["user", "role", "set", "u", "owner"],
      ["idp", "service-account", "create", "--name", "S", "--scope", "trips:read"],
      ["idp", "service-account", "list"],
      ["idp", "service-account", "delete", "abc"],
    ]) {
      const res = await cli(argv, env);
      expect(res.code, argv.join(" ")).toBe(4);
      expect(res.stderr).toContain(`managed_by_idp: this instance trusts ${ISSUER}; manage accounts there`);
    }
    const help = await cli(["--help"], env);
    expect(help.code).toBe(0);
    expect(help.stdout).toMatch(/create-owner[^\n]*\n[^\n]*unavailable: OIDC_ISSUER is set/);
  });

  it("fails the CLI in built-in mode when the module cannot load", async () => {
    await expect(cli(["user", "list"], ENV)).rejects.toThrow();
  });
});
