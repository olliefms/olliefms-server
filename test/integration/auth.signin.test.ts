import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { session as sessionTable } from "../../src/db/schema/index.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

type Via = { path?: string | undefined; type?: string | undefined; forwardedFor?: string };

const signIn = (app: TestApp["app"], ip: string, body: Record<string, unknown> | string, via: Via = {}) =>
  app.request(
    via.path ?? "/v1/auth/sign-in",
    {
      method: "POST",
      headers: {
        "content-type": via.type ?? "application/json",
        ...(via.forwardedFor ? { "x-forwarded-for": via.forwardedFor } : {}),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    from(ip),
  );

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
    const res = await signIn(t.app, "127.0.0.1", {
      username: "jim.phillips",
      password: "correct horse battery",
      roles: ["dispatcher"],
    });
    expect(res.status).toBe(403);
  });
  it("a refused role set leaves no new session row", async () => {
    const user = await createUser(t, {
      username: "role.deny",
      password: "correct horse battery",
      roles: ["driver"],
    });
    const res = await signIn(t.app, "198.51.100.77", {
      username: "role.deny",
      password: "correct horse battery",
      roles: ["owner"],
    });
    expect(res.status).toBe(403);
    const rows = await t.db.select().from(sessionTable).where(eq(sessionTable.userId, user.id));
    expect(rows).toEqual([]);
  });
  it("rejects a wrong password", async () => {
    const res = await signIn(t.app, "127.0.0.1", { username: "jim.phillips", password: "nope" });
    expect(res.status).toBe(401);
  });
  it("requires auth on /v1/me", async () => {
    expect((await t.app.request("/v1/me")).status).toBe(401);
  });
});

const PASSWORD = "correct horse battery";

// Each test uses its own usernames and addresses so the buckets one test
// exhausts can't leak into another.
describe("sign-in throttling", () => {
  const attempt = (ip: string, body: Record<string, string> | string, path?: string, type?: string) =>
    signIn(t.app, ip, body, { path, type });

  it("refuses the right password after 100 failures for a username across addresses", async () => {
    await createUser(t, { username: "bruce.force", password: PASSWORD, roles: ["driver"] });
    for (let i = 0; i < 100; i++) {
      const res = await attempt(`198.51.100.${i}`, { username: "bruce.force", password: `guess-${i}` });
      expect(res.status).toBe(401);
    }
    const res = await attempt("198.51.100.250", { username: "bruce.force", password: PASSWORD });
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    expect(await res.json()).toMatchObject({
      type: "https://olliefms.org/problems/too-many-requests",
      status: 429,
    });
  });

  it("refuses an address after 30 failures across usernames, whatever X-Forwarded-For says", async () => {
    await createUser(t, { username: "ivy.spray", password: PASSWORD, roles: ["driver"] });
    const spoofed = (body: Record<string, string>, i: number) =>
      signIn(t.app, "203.0.113.1", body, { forwardedFor: `10.0.0.${i}` });
    for (let i = 0; i < 30; i++) {
      expect((await spoofed({ username: `spray.${i}`, password: "Summer2026!" }, i)).status).toBe(401);
    }
    expect((await spoofed({ username: "ivy.spray", password: PASSWORD }, 250)).status).toBe(429);
    expect((await attempt("203.0.113.2", { username: "ivy.spray", password: PASSWORD })).status).toBe(200);
  });

  it("throttles unknown usernames exactly like real ones", async () => {
    await createUser(t, { username: "real.user", password: PASSWORD, roles: ["driver"] });
    const statuses = async (username: string, ip: string) => {
      const out: number[] = [];
      for (let i = 0; i < 15; i++) out.push((await attempt(ip, { username, password: "wrong" })).status);
      return out;
    };
    const real = await statuses("real.user", "192.0.2.1");
    expect(real).toContain(429);
    expect(await statuses("ghost.user", "192.0.2.2")).toEqual(real);
  });

  it("locks a burst of failures out of only its own address and username", async () => {
    await createUser(t, { username: "olive.owner", password: PASSWORD, roles: ["owner"] });
    await createUser(t, { username: "nat.neighbour", password: PASSWORD, roles: ["driver"] });
    const guess = async (i: number) =>
      (await attempt("203.0.113.10", { username: "olive.owner", password: `guess-${i}` })).status;
    const statuses = await Promise.all(Array.from({ length: 40 }, (_, i) => guess(i)));
    const tally: Record<number, number> = {};
    for (const s of statuses) tally[s] = (tally[s] ?? 0) + 1;
    expect(tally).toEqual({ 401: 10, 429: 30 });
    const right = (username: string) => ({ username, password: PASSWORD });
    expect((await attempt("203.0.113.10", right("nat.neighbour"))).status).toBe(200);
    expect((await attempt("203.0.113.11", right("olive.owner"))).status).toBe(200);
  });

  it("doesn't count successful sign-ins, direct or forwarded", async () => {
    await createUser(t, { username: "sue.success", password: PASSWORD, roles: ["driver"] });
    const right = { username: "sue.success", password: PASSWORD };
    for (let i = 0; i < 16; i++) {
      expect((await attempt("203.0.113.20", right)).status).toBe(200);
      expect((await attempt("203.0.113.20", right, "/v1/auth/sign-in/username")).status).toBe(200);
    }
  });

  it("shares limits with sign-ins forwarded to better-auth", async () => {
    await createUser(t, { username: "fwd.user", password: PASSWORD, roles: ["driver"] });
    for (let i = 0; i < 10; i++) {
      const wrong = { username: "fwd.user", password: `guess-${i}` };
      expect((await attempt("198.51.101.1", wrong, "/v1/auth/sign-in/username")).status).toBe(401);
    }
    const right = { username: "fwd.user", password: PASSWORD };
    expect((await attempt("198.51.101.1", right, "/v1/auth/sign-in/username")).status).toBe(429);
    expect((await attempt("198.51.101.1", right)).status).toBe(429);
  });

  it("limits forwarded email sign-ins per email, whatever the case or body encoding", async () => {
    await createUser(t, {
      username: "fwd.email",
      email: "fwd.email@example.test",
      password: PASSWORD,
      roles: ["driver"],
    });
    for (let i = 0; i < 10; i++) {
      await attempt(
        "198.51.102.1",
        `email=FWD.Email%40example.test&password=guess-${i}`,
        "/v1/auth/sign-in/email",
        "application/x-www-form-urlencoded",
      );
    }
    const res = await attempt(
      "198.51.102.1",
      { email: "fwd.email@example.test", password: PASSWORD },
      "/v1/auth/sign-in/email",
    );
    expect(res.status).toBe(429);
  });

  it("limits forwarded sign-ins per address even when the body can't be read", async () => {
    await createUser(t, { username: "fwd.ip", password: PASSWORD, roles: ["driver"] });
    for (let i = 0; i < 30; i++) await attempt("203.0.113.3", "{not json", "/v1/auth/sign-in/username");
    const res = await attempt(
      "203.0.113.3",
      { username: "fwd.ip", password: PASSWORD },
      "/v1/auth/sign-in/username",
    );
    expect(res.status).toBe(429);
  });

  it("does not spend a real account's attempts on a username the plugin rejects", async () => {
    const malformed = { username: "Jim.Phillips", password: PASSWORD };
    const right = { username: "jim.phillips", password: PASSWORD };
    for (let i = 0; i < 10; i++) expect((await attempt("203.0.113.77", malformed)).status).toBe(401);
    expect((await attempt("203.0.113.77", right)).status).toBe(200);
    expect((await attempt("203.0.113.78", right)).status).toBe(200);
    for (let i = 0; i < 10; i++) {
      expect((await attempt("203.0.113.81", malformed, "/v1/auth/sign-in/username")).status).toBe(422);
    }
    expect((await attempt("203.0.113.81", right)).status).toBe(200);
  });

  it("still refuses an address after 30 usernames the plugin rejects", async () => {
    const right = { username: "jim.phillips", password: PASSWORD };
    for (let i = 0; i < 30; i++) {
      expect((await attempt("203.0.113.79", { username: `Bad.User.${i}`, password: "x" })).status).toBe(401);
    }
    expect((await attempt("203.0.113.79", right)).status).toBe(429);
    expect((await attempt("203.0.113.80", right)).status).toBe(200);
  });

  it("uses one account budget for the username and the account email", async () => {
    await createUser(t, { username: "alias.victim", password: PASSWORD, roles: ["owner"] });
    const ip = "10.4.0.40";
    for (let i = 0; i < 10; i++) {
      expect((await attempt(ip, { username: "alias.victim", password: `g${i}` })).status).toBe(401);
    }
    expect((await attempt(ip, { username: "alias.victim", password: "g10" })).status).toBe(429);
    const viaEmail: number[] = [];
    for (let i = 0; i < 10; i++) {
      viaEmail.push(
        (
          await attempt(
            ip,
            { email: "alias.victim@local.invalid", password: `e${i}` },
            "/v1/auth/sign-in/email",
          )
        ).status,
      );
    }
    expect(viaEmail).toEqual(Array(10).fill(429));
  });

  it("keeps the per-account backstop at 100 across username and email", async () => {
    await createUser(t, { username: "alias.backstop", password: PASSWORD, roles: ["owner"] });
    for (let i = 0; i < 100; i++) {
      await attempt(`10.5.${Math.floor(i / 250)}.${i % 250}`, {
        username: "alias.backstop",
        password: `g${i}`,
      });
    }
    expect((await attempt("10.5.1.200", { username: "alias.backstop", password: PASSWORD })).status).toBe(
      429,
    );
    const viaEmail: number[] = [];
    for (let i = 0; i < 100; i++) {
      viaEmail.push(
        (
          await attempt(
            `10.6.${Math.floor(i / 250)}.${i % 250}`,
            { email: "alias.backstop@local.invalid", password: `e${i}` },
            "/v1/auth/sign-in/email",
          )
        ).status,
      );
    }
    expect(viaEmail).toEqual(Array(100).fill(429));
  }, 120_000);
});

// An outer proxy at 10.0.0.1 forwards to an inner one at 10.0.0.2, which
// connects to the server. Each appends the address it saw.
describe("sign-in throttling behind two trusted proxies", () => {
  let proxied: TestApp;
  beforeAll(async () => {
    proxied = await testApp({ TRUSTED_PROXY_HOPS: "2" });
    await createUser(proxied, { username: "pat.proxied", password: PASSWORD, roles: ["driver"] });
  });
  afterAll(async () => {
    await proxied.stop();
  });

  it("takes the client address from the second X-Forwarded-For entry from the right", async () => {
    const via = (forwardedFor: string, body: Record<string, string>) =>
      signIn(proxied.app, "10.0.0.2", body, { forwardedFor });
    // What the two proxies append for a client at 198.51.100.7.
    const appended = "198.51.100.7, 10.0.0.1";
    for (let i = 0; i < 30; i++) {
      const res = await via(`192.0.2.${i}, ${appended}`, { username: `spray.${i}`, password: "x" });
      expect(res.status).toBe(401);
    }
    const ours = { username: "pat.proxied", password: PASSWORD };
    expect((await via(`192.0.2.250, ${appended}`, ours)).status).toBe(429);
    expect((await via("198.51.100.8, 10.0.0.1", ours)).status).toBe(200);
  });

  it("falls back to the socket address when X-Forwarded-For lists fewer addresses than proxies", async () => {
    const short = (forwardedFor: string, body: Record<string, string>) =>
      signIn(proxied.app, "10.0.0.3", body, { forwardedFor });
    for (let i = 0; i < 30; i++) {
      expect((await short(`198.51.101.${i}`, { username: `short.${i}`, password: "x" })).status).toBe(401);
    }
    const res = await short("198.51.101.250", { username: "pat.proxied", password: PASSWORD });
    expect(res.status).toBe(429);
  });
});
