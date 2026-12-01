import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { roleScopes } from "../../src/auth/roles.js";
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
    const body = (await me.json()) as { scopes: string[] };
    expect(body).toMatchObject({
      username: "jim.phillips",
      roles: ["owner", "driver"],
      scopedDown: false,
    });
    expect([...body.scopes].sort()).toEqual(
      [...new Set([...roleScopes("owner"), ...roleScopes("driver")])].sort(),
    );
  });
  it("scopes a session down to a subset of roles", async () => {
    const s = await signInAs(t, "jim.phillips", "correct horse battery", ["driver"]);
    const me = await (await t.app.request("/v1/me", { headers: s.headers })).json();
    expect(me).toMatchObject({ roles: ["driver"], scopedDown: true });
    expect((me as { scopes: string[] }).scopes).not.toContain("system:admin");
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
