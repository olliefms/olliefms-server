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
        "/v1/principals",
        "/v1/principals/{id}",
        "/v1/principals/{id}/disable",
        "/v1/principals/{id}/enable",
      ]),
    );
    expect(paths.filter((path) => path.includes("api-key"))).toEqual([]);
    expect(doc.paths["/v1/events/stream"].get.responses["200"].content).toHaveProperty("text/event-stream");
    // The legacy session bearer's routes are gone (#18): no sign-in here, and
    // no own-session exemption.
    expect(paths.filter((path) => path.startsWith("/v1/auth"))).toEqual([]);
    const text = JSON.stringify(doc);
    expect(text).not.toContain("auth.signIn");
    expect(text).not.toContain("x-own-session-without-scope");
    expect(paths.filter((path) => path.includes("device-sessions") || path === "/v1/auth/unlock")).toEqual(
      [],
    );
    expect(doc.paths["/v1/devices/{id}/unlock"].post.responses).toHaveProperty("413");
    expect(doc.paths["/v1/devices/{id}/unlock"].post.responses).not.toHaveProperty("423");
    expect(
      Object.keys(
        doc.paths["/v1/devices/{id}/unlock"].post.requestBody.content["application/json"].schema.properties,
      ),
    ).toEqual(["secret"]);
    expect(doc.paths["/v1/devices"].post.responses).toHaveProperty("413");
    for (const operation of [doc.paths["/v1/devices/{id}/unlock"].post, doc.paths["/v1/devices"].post]) {
      expect(
        operation.responses["413"].content["application/problem+json"].schema.properties.type.enum,
      ).toEqual(["https://olliefms.org/problems/payload-too-large"]);
    }
    const forbidden = "https://olliefms.org/problems/forbidden";
    const guarded = [doc.paths["/v1/users/{id}/credentials/{credId}"].delete];
    // On another user's account the user routes can also refuse for a scope.
    const userRefusals = [forbidden, "https://olliefms.org/problems/insufficient_scope"];
    for (const operation of guarded) {
      expect(
        operation.responses["403"].content["application/problem+json"].schema.properties.type.enum,
      ).toEqual(userRefusals);
    }
    for (const operation of guarded) {
      expect(operation.responses["413"].description).toBe("Request body exceeds 1 MiB");
      expect(
        operation.responses["413"].content["application/problem+json"].schema.properties.type.enum,
      ).toEqual(["https://olliefms.org/problems/payload-too-large"]);
    }
  });
});
