import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetRegistry } from "../../src/actions/registry.js";
import { idempotencyKeys } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";
import { registerWidgetActions, seedWidget, widgets } from "../helpers/widgets.js";

let t: TestApp;
let h: Record<string, string>;
let ownerId: string;
beforeAll(async () => {
  resetRegistry();
  registerWidgetActions();
  t = await testApp();
  const o = await createUser(t, {
    username: "olivia.owner",
    password: "correct horse battery",
    roles: ["owner"],
  });
  ownerId = o.id;
  h = (await accessTokenFor(t, "olivia.owner")).headers;
  seedWidget("w1", o.id);
  seedWidget("w2", o.id);
  seedWidget("w3", o.id);
  seedWidget("w4", o.id);
});
afterAll(async () => {
  await t.stop();
});

describe("idempotency", () => {
  it("replays the first response for a repeated key", async () => {
    const req = () =>
      t.app.request("/v1/widgets/w1/poke", {
        method: "POST",
        headers: { ...h, "content-type": "application/json", "idempotency-key": "abc-123" },
        body: JSON.stringify({ times: 3 }),
      });
    const a = await (await req()).json();
    const b = await (await req()).json();
    expect(a).toEqual(b);
    expect(widgets.get("w1")?.pokes).toBe(3);
  });

  it("rejects the same key with a different path", async () => {
    const res = await t.app.request("/v1/widgets/w1/poke", {
      method: "POST",
      headers: { ...h, "content-type": "application/json", "idempotency-key": "abc-456" },
      body: JSON.stringify({ times: 1 }),
    });
    expect(res.status).toBe(200);
    const other = await t.app.request("/v1/widgets/w2/poke", {
      method: "POST",
      headers: { ...h, "content-type": "application/json", "idempotency-key": "abc-456" },
      body: JSON.stringify({ times: 1 }),
    });
    expect(other.status).toBe(422);
  });

  it("executes exactly once under concurrent requests with the same key", async () => {
    const req = () =>
      t.app.request("/v1/widgets/w3/poke", {
        method: "POST",
        headers: { ...h, "content-type": "application/json", "idempotency-key": "concurrent-1" },
        body: JSON.stringify({ times: 5 }),
      });
    const [r1, r2] = await Promise.all([req(), req()]);
    expect(widgets.get("w3")?.pokes).toBe(5);
    if (r1.status === 200 && r2.status === 200) {
      expect(await r1.json()).toEqual(await r2.json());
    } else {
      expect([r1.status, r2.status]).toContain(409);
    }
  });

  it("treats a key older than 24h as expired and re-runs the handler", async () => {
    const stale = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await t.db.insert(idempotencyKeys).values({
      key: "stale-key",
      principalId: `principal:${ownerId}`,
      method: "POST",
      path: "/v1/widgets/w4/poke",
      status: 200,
      body: { id: "w4", pokes: 999 },
      createdAt: stale,
    });
    const res = await t.app.request("/v1/widgets/w4/poke", {
      method: "POST",
      headers: { ...h, "content-type": "application/json", "idempotency-key": "stale-key" },
      body: JSON.stringify({ times: 2 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pokes: number };
    expect(body.pokes).toBe(2);
    expect(widgets.get("w4")?.pokes).toBe(2);
  });
});
