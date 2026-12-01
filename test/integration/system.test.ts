import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetRegistry } from "../../src/actions/registry.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";
import { registerWidgetActions } from "../helpers/widgets.js";

let t: TestApp;
beforeAll(async () => {
  resetRegistry();
  registerWidgetActions();
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

describe("system", () => {
  it("publishes version and capabilities without auth", async () => {
    const res = await t.app.request("/v1/system/version");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ version: "test", apiMajor: 1, minSdkVersion: "3.0.0", deprecations: [] });
    expect(body.capabilities).toEqual(
      expect.arrayContaining(["widgets.poke", "events.stream", "auth.device-credentials"]),
    );
  });
  it("requires auth for the actions descriptor", async () => {
    expect((await t.app.request("/v1/system/actions")).status).toBe(401);
    await createUser(t, { username: "olivia.owner", password: "correct horse battery", roles: ["owner"] });
    const h = (await accessTokenFor(t, "olivia.owner")).headers;
    const body = await (await t.app.request("/v1/system/actions", { headers: h })).json();
    expect(body.actions[0]).toMatchObject({
      name: "poke_widget",
      capability: "widgets.poke",
      scope: "olliefms:maintenance:delete",
    });
  });
  it("serves llms.txt", async () => {
    const res = await t.app.request("/llms.txt");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("olliefms");
  });
});
