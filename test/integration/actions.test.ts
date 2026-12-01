import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetRegistry } from "../../src/actions/registry.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import { registerWidgetActions, seedWidget } from "../helpers/widgets.js";

let t: TestApp;
let ownerH: Record<string, string>;
let driverH: Record<string, string>;
let scopedDriverH: Record<string, string>;
let driverWithPoke: string;
beforeAll(async () => {
  resetRegistry();
  registerWidgetActions();
  t = await testApp();
  const o = await createUser(t, {
    username: "olivia.owner",
    password: "correct horse battery",
    roles: ["owner"],
  });
  const d = await createUser(t, {
    username: "dan.driver",
    password: "correct horse battery",
    roles: ["driver"],
  });
  driverWithPoke = (
    await createUser(t, {
      username: "diego.driver",
      password: "correct horse battery",
      roles: ["driver"],
      extraScopes: ["maintenance:delete"],
    })
  ).id;
  ownerH = (await signInAs(t, "olivia.owner", "correct horse battery")).headers;
  driverH = (await signInAs(t, "dan.driver", "correct horse battery")).headers;
  scopedDriverH = (await signInAs(t, "diego.driver", "correct horse battery")).headers;
  seedWidget("w1", o.id);
  seedWidget("w2", d.id);
});
afterAll(async () => {
  await t.stop();
});

const post = (path: string, h: Record<string, string>, body: unknown = {}) =>
  t.app.request(path, {
    method: "POST",
    headers: { ...h, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("actions", () => {
  it("mounts POST /v1/{resource}/{id}/{action} and presents with the caller's mask", async () => {
    const res = await post("/v1/widgets/w1/poke", ownerH, { times: 2 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "w1", owner: expect.any(String), pokes: 2, secret: "s" });
  });
  it("enforces scope before loading", async () => {
    expect((await post("/v1/widgets/w1/poke", driverH)).status).toBe(403);
  });
  it("validates input", async () => {
    const res = await post("/v1/widgets/w1/poke", ownerH, { times: 0 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/validation" });
  });
  it("rejects an unknown field with 400", async () => {
    const res = await post("/v1/widgets/w1/poke", ownerH, { times: 1, extra: "nope" });
    expect(res.status).toBe(400);
  });
  it("appears in openapi.json", async () => {
    const doc = await (await t.app.request("/openapi.json")).json();
    expect(doc.paths["/v1/widgets/{id}/poke"].post.operationId).toBe("widgets.poke");
  });
  it("returns 404 problem+json when the owner pokes a missing widget", async () => {
    const res = await post("/v1/widgets/missing/poke", ownerH, { times: 1 });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/not-found" });
  });
  it("presents a driver the base fields only", async () => {
    seedWidget("w3", driverWithPoke);
    const res = await post("/v1/widgets/w3/poke", scopedDriverH, { times: 1 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "w3", pokes: 1 });
  });
  it("returns 403 with the deny reason when a driver pokes someone else's widget", async () => {
    const res = await post("/v1/widgets/w1/poke", scopedDriverH, { times: 1 });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toMatchObject({
      type: "https://olliefms.org/problems/forbidden",
      detail: "not your widget",
    });
  });
});
