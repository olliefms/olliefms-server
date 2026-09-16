import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetRegistry } from "../../src/actions/registry.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import { registerWidgetActions, seedWidget, widgets } from "../helpers/widgets.js";

let t: TestApp;
let h: Record<string, string>;
beforeAll(async () => {
  resetRegistry();
  registerWidgetActions();
  t = await testApp();
  const o = await createUser(t, {
    username: "olivia.owner",
    password: "correct horse battery",
    roles: ["owner"],
  });
  h = (await signInAs(t, "olivia.owner", "correct horse battery")).headers;
  seedWidget("w1", o.id);
  seedWidget("w2", o.id);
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
});
