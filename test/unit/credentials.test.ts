import { describe, expect, it } from "vitest";
import { assertRoutesClassified, routeAuthFor } from "../../src/policy/credentials.js";
import { stubApp } from "../helpers/stubApp.js";

// Building the app declares every route.
stubApp();

describe("the declared route a request reaches", () => {
  it("knows the credential routes, sign-in free, by template and by concrete path", () => {
    const known = [
      ["DELETE", "/v1/users/11111111-1111-4111-8111-111111111111/credentials/c"],
      ["DELETE", "/v1/users/:id/credentials/:credId"],
      ["GET", "/v1/users/:id/credentials"],
      ["HEAD", "/v1/users/:id/credentials"],
      ["POST", "/v1/devices/:id/unlock"],
      ["POST", "/v1/devices/11111111-1111-4111-8111-111111111111/unlock"],
      ["POST", "/v1/devices/pair"],
      ["POST", "/v1/devices"],
      ["HEAD", "/v1/me"],
      ["GET", "/v1/me"],
    ] as const;
    for (const [method, path] of known) expect(routeAuthFor(method, path), `${method} ${path}`).toBeDefined();
  });

  it("knows no unknown path or undeclared method, /v1/auth included", () => {
    const unknown = [
      ["POST", "/v1/auth/sign-in"],
      ["GET", "/v1/auth/get-session"],
      ["GET", "/v1/auth/passkey/list-user-passkeys"],
      ["POST", "/v1/users/:id/credentials/c/rotate"],
      ["POST", "/v1/auth/device-sessions"],
      ["GET", "/v1/no-such-route"],
      ["POST", "/v1/me"],
      ["ALL", "/v1/users/:id/pin"],
      ["ALL", "/v1/not-mounted"],
      ["ALL", "/v1/*"],
      ["ALL", "/v1/auth/*"],
    ] as const;
    for (const [method, path] of unknown) {
      expect(routeAuthFor(method, path), `${method} ${path}`).toBeUndefined();
    }
  });
});

describe("route classification startup check", () => {
  it("buildApp accepts the real router and throws when a route has no class", () => {
    const app = stubApp();
    expect(() => assertRoutesClassified(app.routes)).not.toThrow();
    expect(() => assertRoutesClassified([...app.routes, { method: "PUT", path: "/v1/new-thing" }])).toThrow(
      "Unclassified route: PUT /v1/new-thing",
    );
    expect(() =>
      assertRoutesClassified([...app.routes, { method: "ALL", path: "/v1/users/:id/pin" }]),
    ).toThrow("Unclassified route: ALL /v1/users/:id/pin");
  });
});
