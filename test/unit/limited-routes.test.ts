import { describe, expect, it } from "vitest";
import { CORE_LIMITED_ROUTES, limitedRoutesFor } from "../../src/app.js";
import { REGISTER_PATH } from "../../src/idp/dcr.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { AUTHORIZATION_SERVER_ROUTES } from "../../src/idp/oauthRoutes.js";
import { stubBuiltinConfig } from "../../src/idp/stubConfig.js";

// The routes the per-network limiter guards (docs/design/rate-limiter.md): the
// class table, no route twice, and every path one the module really mounts.

function builtin(dcr: boolean) {
  const base = stubBuiltinConfig("olliefms:");
  if (!base.idp) throw new Error("the stub is built-in");
  const config = { ...base, idp: { ...base.idp, dcr: dcr ? { scopes: ["olliefms:trips:read"] } : null } };
  return createBuiltinAccounts({
    db: null as never,
    config,
    authServer: { handler: () => new Response() } as never,
  });
}

const table = (dcr: boolean) =>
  limitedRoutesFor(builtin(dcr)).map(
    (r) => `${r.method} ${r.path} ${r.limitClass}${r.failure ? `+${r.failure.limitClass}` : ""}`,
  );

describe("limited routes", () => {
  it("are the design's class table, with registration only under IDP_DCR=on", () => {
    const expected = [
      "POST /v1/devices/:id/unlock unlock",
      "POST /idp/oauth2/token token+token-failure",
      "POST /idp/oauth2/revoke token+token-failure",
      "GET /idp/oauth2/authorize authorize",
      "GET /idp/sign-in authorize",
      "GET /idp/consent authorize",
      "POST /idp/consent authorize",
      "POST /idp/sign-in sign-in",
      "POST /idp/sign-in/passkey-options passkey",
      "POST /idp/account/reset reset",
      "POST /idp/account/reset/account reset",
      "POST /idp/account/enrol reset",
      "POST /idp/account/enrol/options reset",
    ];
    expect(table(false).sort()).toEqual(expected.sort());
    expect(table(true).sort()).toEqual([...expected, "POST /idp/oauth2/register register"].sort());
  });

  it("are external mode's unlock alone", () => {
    expect(limitedRoutesFor(undefined)).toEqual(CORE_LIMITED_ROUTES);
    expect(CORE_LIMITED_ROUTES.map((r) => r.limitClass)).toEqual(["unlock"]);
  });

  it("name no (method, path) twice", () => {
    const pairs = limitedRoutesFor(builtin(true)).map((r) => `${r.method} ${r.path}`);
    expect(new Set(pairs).size).toBe(pairs.length);
  });

  it("name only routes the module mounts", () => {
    const mounted = new Set([
      ...AUTHORIZATION_SERVER_ROUTES.map((r) => `${r.method} ${r.path}`),
      `POST ${REGISTER_PATH}`,
    ]);
    for (const route of builtin(true).limitedRoutes)
      expect(mounted).toContain(`${route.method} ${route.path}`);
  });

  it("charge page posts only when Origin is the issuer's, and the token endpoint always", () => {
    const routes = builtin(false).limitedRoutes;
    const post = (origin: string | null) =>
      new Request("https://fleet.example.com/idp/sign-in", {
        method: "POST",
        headers: origin ? { origin } : {},
      });
    for (const route of routes.filter((r) => r.method === "POST")) {
      const spends = route.spends ?? (() => true);
      if (route.path === "/idp/oauth2/token" || route.path === "/idp/oauth2/revoke") {
        expect(spends(post("https://evil.example.com")), route.path).toBe(true);
        expect(spends(post(null)), route.path).toBe(true);
      } else {
        expect(spends(post("https://fleet.example.com")), route.path).toBe(true);
        expect(spends(post("https://evil.example.com")), route.path).toBe(false);
        expect(spends(post(null)), route.path).toBe(false);
        expect(spends(post("null")), route.path).toBe(false);
      }
    }
    for (const route of routes.filter((r) => r.method === "GET")) expect(route.spends).toBeUndefined();
  });

  it("count only invalid_client and invalid_grant answers of 400 or 401 as token failures", async () => {
    const route = builtin(false).limitedRoutes.find((r) => r.path === "/idp/oauth2/token");
    const failed = route?.failure?.failed;
    if (!failed) throw new Error("no failure class on the token endpoint");
    const json = (status: number, body: unknown, type = "application/json") =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status,
        headers: { "content-type": type },
      });
    expect(await failed(json(400, { error: "invalid_grant" }))).toBe(true);
    expect(await failed(json(401, { error: "invalid_client" }))).toBe(true);
    expect(await failed(json(400, { error: "invalid_client" }, "application/json;charset=UTF-8"))).toBe(true);
    expect(await failed(json(400, { error: "invalid_request" }))).toBe(false);
    expect(await failed(json(400, { error: "invalid_target" }))).toBe(false);
    expect(await failed(json(400, { error: "unauthorized_client" }))).toBe(false);
    expect(await failed(json(500, { error: "invalid_grant" }))).toBe(false);
    expect(await failed(json(429, { error: "invalid_grant" }))).toBe(false);
    expect(await failed(json(200, { access_token: "x" }))).toBe(false);
    expect(await failed(json(400, "not json"))).toBe(false);
    expect(await failed(json(400, { error: "invalid_grant" }, "text/plain"))).toBe(false);
  });
});
