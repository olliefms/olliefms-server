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
        "/v1/principals",
        "/v1/principals/{id}",
        "/v1/principals/{id}/disable",
        "/v1/principals/{id}/enable",
      ]),
    );
    expect(doc.paths["/v1/events/stream"].get.responses["200"].content).toHaveProperty("text/event-stream");
    expect(doc.paths["/v1/auth/sign-in"].post.responses).toHaveProperty("403");
    expect(doc.paths["/v1/auth/sign-in"].post.responses).toHaveProperty("413");
    expect(doc.paths["/v1/auth/unlock"].post.responses).toHaveProperty("423");
    expect(doc.paths["/v1/auth/unlock"].post.responses).toHaveProperty("413");
    expect(doc.paths["/v1/auth/device-sessions"].post.responses).toHaveProperty("413");
    for (const operation of [
      doc.paths["/v1/auth/sign-in"].post,
      doc.paths["/v1/auth/unlock"].post,
      doc.paths["/v1/auth/device-sessions"].post,
    ]) {
      expect(
        operation.responses["413"].content["application/problem+json"].schema.properties.type.enum,
      ).toEqual(["https://olliefms.org/problems/payload-too-large"]);
    }
    const createKey = doc.paths["/v1/users/{id}/api-keys"].post;
    expect(createKey.requestBody.content["application/json"].schema.properties.name.maxLength).toBe(32);
    expect(createKey.requestBody.content["application/json"].schema.properties.expiresInDays.maximum).toBe(
      365,
    );
    expect(createKey.parameters.find((p: { name: string }) => p.name === "id").schema.format).toBe("uuid");
    const forbidden = "https://olliefms.org/problems/forbidden";
    const guarded = [
      doc.paths["/v1/auth/device-sessions"].post,
      doc.paths["/v1/users/{id}/api-keys"].post,
      doc.paths["/v1/users/{id}/api-keys/{keyId}"].delete,
      doc.paths["/v1/users/{id}/credentials/{credId}"].delete,
    ];
    // On another user's account the user routes can also refuse for a scope.
    const userRefusals = [forbidden, "https://olliefms.org/problems/insufficient_scope"];
    for (const [index, operation] of guarded.entries()) {
      expect(
        operation.responses["403"].content["application/problem+json"].schema.properties.type.enum,
      ).toEqual(index === 0 ? [forbidden] : userRefusals);
    }
    for (const operation of guarded.slice(1)) {
      expect(operation.responses["413"].description).toBe("Request body exceeds 1 MiB");
      expect(
        operation.responses["413"].content["application/problem+json"].schema.properties.type.enum,
      ).toEqual(["https://olliefms.org/problems/payload-too-large"]);
    }
  });
});
