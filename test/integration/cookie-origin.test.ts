import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { principal as principalTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { SECRETS } from "../helpers/cli.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

// A legacy session also travels as a cookie, which a browser attaches to a
// request another site's page makes. On every /v1 route, a cookie-borne
// session's write is refused when the request says it came from an origin
// that is neither the API's own nor a configured CORS origin. A bearer is
// never attached by a browser, and a client that sends neither Origin nor
// Fetch Metadata is no browser: both are unaffected.

const CORS = "https://fleet.example.com";
const EVIL = "https://evil.sibling.example";

let t: TestApp;
let cookie: string;
let bearer: Record<string, string>;
let targetId: string;

type Json = Record<string, unknown>;

// The cookie better-auth sets for a session token: token.signature.
const cookieFor = (token: string) => {
  const sig = createHmac("sha256", t.config.authSecret).update(token).digest("base64");
  return `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
};

async function post(path: string, headers: Record<string, string>, body?: { type: string; text: string }) {
  const res = await t.app.request(path, {
    method: "POST",
    headers: { ...headers, ...(body ? { "content-type": body.type } : {}) },
    ...(body ? { body: body.text } : {}),
  });
  const text = await res.text();
  let parsed: Json = {};
  try {
    parsed = JSON.parse(text) as Json;
  } catch {}
  return { status: res.status, body: parsed };
}

const statusOf = async (id: string) =>
  (
    await t.db.select({ status: principalTable.status }).from(principalTable).where(eq(principalTable.id, id))
  )[0]?.status;

beforeAll(async () => {
  t = await testApp({ CORS_ORIGINS: CORS });
  await createUser(t, { username: "ola", password: SECRETS.first, roles: ["owner"] });
  targetId = (await createUser(t, { username: "tim", password: SECRETS.first, roles: ["driver"] })).id;
  const signedIn = await signInAs(t, "ola", SECRETS.first);
  cookie = cookieFor(signedIn.token);
  bearer = signedIn.headers;
});
afterAll(async () => {
  await t.stop();
});

describe("a cookie-borne session's write", () => {
  it("is refused from another site's origin, with or without a body", async () => {
    const empty = await post(`/v1/idp/users/${targetId}/disable`, { cookie, origin: EVIL });
    expect(empty.status).toBe(403);
    expect(empty.body.type).toBe("https://olliefms.org/problems/forbidden");
    const plain = await post(
      `/v1/principals/${targetId}/disable`,
      { cookie, origin: EVIL },
      { type: "text/plain", text: "x" },
    );
    expect(plain.status).toBe(403);
    expect((await post(`/v1/idp/users/${targetId}/enable`, { cookie, origin: "null" })).status).toBe(403);
    // The request's own host, but another scheme than PUBLIC_BASE_URL's.
    const scheme = await post(`/v1/principals/${targetId}/disable`, {
      cookie,
      host: "api.internal.example",
      origin: "https://api.internal.example",
    });
    expect(scheme.status).toBe(403);
    expect(await statusOf(targetId)).toBe("active");
  });

  it("is refused when Fetch Metadata says another site sent it and no allowed Origin vouches", async () => {
    for (const site of ["cross-site", "same-site"]) {
      const res = await post(`/v1/principals/${targetId}/disable`, { cookie, "sec-fetch-site": site });
      expect(res.status, site).toBe(403);
    }
    expect(await statusOf(targetId)).toBe("active");
  });

  it("is allowed from the API's own origin, a CORS origin, or a client that is no browser", async () => {
    const own = await post(`/v1/principals/${targetId}/disable`, {
      cookie,
      origin: "http://localhost:3000",
      "sec-fetch-site": "same-origin",
    });
    expect(own.status).toBe(200);
    const listed = await post(`/v1/principals/${targetId}/enable`, {
      cookie,
      origin: CORS,
      "sec-fetch-site": "cross-site",
    });
    expect(listed.status).toBe(200);
    // The request's own host, as behind a proxy that keeps Host, with
    // PUBLIC_BASE_URL's scheme.
    const host = await post(`/v1/principals/${targetId}/disable`, {
      cookie,
      host: "api.internal.example",
      origin: "http://api.internal.example",
    });
    expect(host.status).toBe(200);
    expect((await post(`/v1/principals/${targetId}/enable`, { cookie })).status).toBe(200);
  });

  it("leaves bearer requests, reads and the forwarded auth routes alone", async () => {
    const withBearer = await post(`/v1/principals/${targetId}/disable`, { ...bearer, origin: EVIL });
    expect(withBearer.status).toBe(200);
    expect((await post(`/v1/principals/${targetId}/enable`, { ...bearer, origin: EVIL })).status).toBe(200);
    const read = await t.app.request("/v1/me", { headers: { cookie, origin: EVIL } });
    expect(read.status).toBe(200);
    // sign-out keeps its own checks: whatever it answers, it is not this guard's refusal.
    const out = await post("/v1/auth/sign-out", { cookie, origin: EVIL });
    expect(out.body.detail ?? "").not.toMatch(/cookie/i);
  });
});
