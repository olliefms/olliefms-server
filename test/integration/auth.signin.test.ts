import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
  await createUser(t, {
    username: "jim.phillips",
    password: "correct horse battery",
    roles: ["owner", "driver"],
  });
});
afterAll(async () => {
  await t.stop();
});

describe("sign-in", () => {
  it("returns a bearer token and full roles", async () => {
    const s = await signInAs(t, "jim.phillips", "correct horse battery");
    const me = await t.app.request("/v1/me", { headers: s.headers });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      username: "jim.phillips",
      roles: ["owner", "driver"],
      scopedDown: false,
      scopes: ["*"],
    });
  });
  it("scopes a session down to a subset of roles", async () => {
    const s = await signInAs(t, "jim.phillips", "correct horse battery", ["driver"]);
    const me = await (await t.app.request("/v1/me", { headers: s.headers })).json();
    expect(me).toMatchObject({ roles: ["driver"], scopedDown: true });
    expect((me as { scopes: string[] }).scopes).not.toContain("*");
  });
  it("refuses roles the user does not hold", async () => {
    const res = await t.app.request("/v1/auth/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "jim.phillips",
        password: "correct horse battery",
        roles: ["dispatcher"],
      }),
    });
    expect(res.status).toBe(403);
  });
  it("rejects a wrong password", async () => {
    const res = await t.app.request("/v1/auth/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "jim.phillips", password: "nope" }),
    });
    expect(res.status).toBe(401);
  });
  it("requires auth on /v1/me", async () => {
    expect((await t.app.request("/v1/me")).status).toBe(401);
  });
});

// Each test uses its own usernames and X-Forwarded-For addresses so the
// buckets one test exhausts can't leak into another.
describe("sign-in throttling", () => {
  const PASSWORD = "correct horse battery";
  const attempt = (
    ip: string,
    body: Record<string, string> | string,
    path = "/v1/auth/sign-in",
    type = "application/json",
  ) =>
    t.app.request(path, {
      method: "POST",
      headers: { "content-type": type, "x-forwarded-for": ip },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("refuses the right password after 60 wrong ones for a username, from any address", async () => {
    await createUser(t, { username: "bruce.force", password: PASSWORD, roles: ["driver"] });
    const first = await attempt("198.51.100.0", { username: "bruce.force", password: "guess-0" });
    expect(first.status).toBe(401);
    for (let i = 1; i < 60; i++) {
      await attempt(`198.51.100.${i}`, { username: "bruce.force", password: `guess-${i}` });
    }
    const res = await attempt("198.51.100.250", { username: "bruce.force", password: PASSWORD });
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    expect(await res.json()).toMatchObject({
      type: "https://olliefms.org/problems/too-many-requests",
      status: 429,
    });
  });

  it("refuses an address after attempts across many usernames, without locking those users out", async () => {
    await createUser(t, { username: "ivy.spray", password: PASSWORD, roles: ["driver"] });
    // The proxy appends the address it saw, so a client-chosen prefix changes nothing.
    for (let i = 0; i < 60; i++) {
      await attempt(`10.0.0.${i}, 203.0.113.1`, { username: `spray.${i}`, password: "Summer2026!" });
    }
    for (let i = 0; i < 20; i++) {
      const res = await attempt("10.9.9.9, 203.0.113.1", { username: "ivy.spray", password: PASSWORD });
      expect(res.status).toBe(429);
    }
    expect((await attempt("203.0.113.2", { username: "ivy.spray", password: PASSWORD })).status).toBe(200);
  });

  it("throttles unknown usernames exactly like real ones", async () => {
    await createUser(t, { username: "real.user", password: PASSWORD, roles: ["driver"] });
    const statuses = async (username: string) => {
      const out: number[] = [];
      for (let i = 0; i < 15; i++) {
        out.push((await attempt(`192.0.2.${i}`, { username, password: "wrong" })).status);
      }
      return out;
    };
    const real = await statuses("real.user");
    expect(real).toContain(429);
    expect(await statuses("ghost.user")).toEqual(real);
  });

  it("shares a username's limit with sign-ins forwarded to better-auth", async () => {
    await createUser(t, { username: "fwd.user", password: PASSWORD, roles: ["driver"] });
    for (let i = 0; i < 60; i++) {
      await attempt(
        `198.51.101.${i}`,
        { username: "fwd.user", password: `guess-${i}` },
        "/v1/auth/sign-in/username",
      );
    }
    const forwarded = await attempt(
      "198.51.101.250",
      { username: "fwd.user", password: PASSWORD },
      "/v1/auth/sign-in/username",
    );
    expect(forwarded.status).toBe(429);
    expect((await attempt("198.51.101.251", { username: "fwd.user", password: PASSWORD })).status).toBe(429);
  });

  it("limits forwarded email sign-ins per email, whatever the case or body encoding", async () => {
    await createUser(t, {
      username: "fwd.email",
      email: "fwd.email@example.test",
      password: PASSWORD,
      roles: ["driver"],
    });
    for (let i = 0; i < 60; i++) {
      await attempt(
        `198.51.102.${i}`,
        `email=FWD.Email%40example.test&password=guess-${i}`,
        "/v1/auth/sign-in/email",
        "application/x-www-form-urlencoded",
      );
    }
    const res = await attempt(
      "198.51.102.250",
      { email: "fwd.email@example.test", password: PASSWORD },
      "/v1/auth/sign-in/email",
    );
    expect(res.status).toBe(429);
  });

  it("limits forwarded sign-ins per address even when the body can't be read", async () => {
    await createUser(t, { username: "fwd.ip", password: PASSWORD, roles: ["driver"] });
    for (let i = 0; i < 60; i++) await attempt("203.0.113.3", "{not json", "/v1/auth/sign-in/username");
    const res = await attempt(
      "203.0.113.3",
      { username: "fwd.ip", password: PASSWORD },
      "/v1/auth/sign-in/username",
    );
    expect(res.status).toBe(429);
  });
});
