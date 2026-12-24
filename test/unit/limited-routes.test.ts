import { describe, expect, it } from "vitest";
import { coreLimitedRoutes, limitedRoutesFor } from "../../src/app.js";
import { REGISTER_PATH } from "../../src/idp/dcr.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { AUTHORIZATION_SERVER_ROUTES } from "../../src/idp/oauthRoutes.js";
import { stubBuiltinConfig } from "../../src/idp/stubConfig.js";

// The routes the per-network limiter guards (docs/design/rate-limiter.md): the
// class table, no route twice, and every path one the module really mounts.

const stub = { ...stubBuiltinConfig("olliefms:"), corsOrigins: ["https://app.example.com"] };

function builtin(dcr: boolean) {
  const base = stubBuiltinConfig("olliefms:");
  if (!base.idp) throw new Error("the stub is built-in");
  const config = {
    ...base,
    corsOrigins: ["https://app.example.com"],
    idp: { ...base.idp, dcr: dcr ? { scopes: ["olliefms:trips:read"] } : null },
  };
  return createBuiltinAccounts({
    db: null as never,
    config,
    authServer: { handler: () => new Response() } as never,
  });
}

// Signing up for a load's updates on its tracking page (src/tracking/routes.ts).
const SIGNUP = [
  "POST /track/:token/updates/email tracking-signup",
  "POST /track/:token/updates/webhook tracking-signup",
  "POST /track/:token/confirm/:code tracking-signup",
  "POST /v1/tracking/:token/subscriptions tracking-signup",
  "POST /v1/tracking/:token/webhooks tracking-signup",
];

const table = (dcr: boolean) =>
  limitedRoutesFor(stub, builtin(dcr)).map(
    (r) => `${r.method} ${r.path} ${r.limitClass}${r.failure ? `+${r.failure.limitClass}` : ""}`,
  );

describe("limited routes", () => {
  it("are the design's class table, with registration only under IDP_DCR=on", () => {
    const expected = [
      "POST /v1/devices/:id/unlock unlock",
      "POST /v1/devices/pair pair",
      "GET /track/:token tracking+tracking-failure",
      "GET /v1/tracking/:token tracking+tracking-failure",
      ...SIGNUP,
      "POST /idp/oauth2/token token+token-failure",
      "POST /idp/oauth2/revoke token+token-failure",
      "GET /idp/oauth2/authorize authorize",
      "GET /idp/sign-in authorize",
      "GET /idp/sign-in/company/callback authorize",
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

  it("are external mode's unlock, pairing and tracking alone", () => {
    expect(limitedRoutesFor(stub, undefined).map((r) => r.limitClass)).toEqual([
      "unlock",
      "pair",
      "tracking",
      "tracking",
      ...SIGNUP.map(() => "tracking-signup"),
    ]);
    expect(coreLimitedRoutes(stub).map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /v1/devices/:id/unlock",
      "POST /v1/devices/pair",
      "GET /track/:token",
      "GET /v1/tracking/:token",
      ...SIGNUP.map((s) => s.replace(/ tracking-signup$/, "")),
    ]);
  });

  it("name no (method, path) twice", () => {
    const pairs = limitedRoutesFor(stub, builtin(true)).map((r) => `${r.method} ${r.path}`);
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

  it("charge a post only when its Origin passes, and a page GET only when it is no cross-site subresource", () => {
    const routes = [...builtin(false).limitedRoutes, ...coreLimitedRoutes(stub)];
    const post = (origin: string | null) =>
      new Request("https://fleet.example.com/idp/sign-in", {
        method: "POST",
        headers: origin ? { origin } : {},
      });
    for (const route of routes.filter((r) => r.method === "POST")) {
      const spends = route.spends ?? (() => true);
      // Never a foreign Origin, "null" included.
      expect(spends(post("https://evil.example.com")), route.path).toBe(false);
      expect(spends(post("null")), route.path).toBe(false);
      expect(spends(post("https://fleet.example.com")), route.path).toBe(true);
      if (route.limitClass === "tracking-signup") {
        // A broker's system sends no Origin; only the tracking page's own posts carry one.
        expect(spends(post(null)), route.path).toBe(true);
        expect(spends(post("https://app.example.com")), route.path).toBe(false);
      } else if (
        ["/idp/oauth2/token", "/idp/oauth2/revoke", "/v1/devices/:id/unlock", "/v1/devices/pair"].includes(
          route.path,
        )
      ) {
        // Server and device clients send no Origin; a listed browser client may call them.
        expect(spends(post(null)), route.path).toBe(true);
        expect(spends(post("https://app.example.com")), route.path).toBe(true);
        for (const app of ["capacitor://localhost", "ionic://localhost", "tauri://localhost"]) {
          expect(spends(post(app)), `${route.path} ${app}`).toBe(true);
        }
        for (const bad of ["http://evil.example.com", "capacitor://a, https://evil.example.com", "garbage"]) {
          expect(spends(post(bad)), `${route.path} ${bad}`).toBe(false);
        }
      } else {
        // A page post must come from the page.
        expect(spends(post(null)), route.path).toBe(false);
        expect(spends(post("https://app.example.com")), route.path).toBe(false);
      }
    }
    const get = (headers: Record<string, string>) =>
      new Request("https://fleet.example.com/idp/sign-in", { headers });
    const cross = { "sec-fetch-site": "cross-site" };
    // The public tracking page and JSON spend on every request: their handlers
    // refuse nothing cheaply, and emptying a network's bucket only holds back
    // tracking there (docs/operations/tracking.md).
    for (const route of routes.filter((r) => r.method === "GET" && !r.path.includes("track"))) {
      const spends = route.spends ?? (() => true);
      expect(spends(get({})), route.path).toBe(true);
      expect(
        spends(get({ ...cross, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" })),
        route.path,
      ).toBe(true);
      expect(spends(get({ "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" })), route.path).toBe(
        true,
      );
      expect(
        spends(get({ ...cross, "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" })),
        route.path,
      ).toBe(false);
      expect(spends(get({ ...cross, "sec-fetch-mode": "cors" })), route.path).toBe(false);
      expect(
        spends(get({ ...cross, "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" })),
        route.path,
      ).toBe(false);
      expect(spends(get({ "sec-purpose": "prefetch" })), route.path).toBe(false);
      expect(spends(get({ "sec-purpose": "prefetch;prerender" })), route.path).toBe(false);
    }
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
