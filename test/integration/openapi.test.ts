import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetRegistry } from "../../src/actions/registry.js";
import { type TestApp, testApp } from "../helpers/app.js";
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

describe("openapi.json", () => {
  it("documents every hand-mounted route", async () => {
    const doc = await (await t.app.request("/openapi.json")).json();
    const paths = Object.keys(doc.paths);
    expect(paths).toEqual(
      expect.arrayContaining([
        "/v1/system/version",
        "/v1/system/health",
        "/v1/system/actions",
        "/v1/me",
        "/v1/events",
        "/v1/events/stream",
        "/v1/users/{id}/credentials",
        "/v1/users/{id}/credentials/{credId}",
        "/v1/users/{id}/api-keys",
        "/v1/users/{id}/api-keys/{keyId}",
      ]),
    );
    expect(doc.paths["/v1/events/stream"].get.responses["200"].content).toHaveProperty("text/event-stream");
  });
});
