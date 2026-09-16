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
