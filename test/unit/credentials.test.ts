import { describe, expect, it } from "vitest";
import type { Principal } from "../../src/core/auth/principal.js";
import { FORWARDED_AUTH_ROUTES } from "../../src/idp/routes.js";
import {
  assertRoutesClassified,
  canManageCredentials,
  credentialDecision,
} from "../../src/policy/credentials.js";
import { isDeny } from "../../src/policy/types.js";
import { stubApp } from "../helpers/stubApp.js";

const user = (over: Partial<Extract<Principal, { kind: "user" }>> = {}): Principal => ({
  kind: "user",
  principalId: "principal-1",
  label: "user",
  displayName: "user-1",
  userId: "user-1",
  sessionId: "session-1",
  scopes: ["users:write"],
  scopedDown: false,
  ...over,
});

describe("credential route decision", () => {
  it("guards the registered mint and remove routes, including hono templates", () => {
    const guarded = [
      ["DELETE", "/v1/users/11111111-1111-4111-8111-111111111111/credentials/c"],
      ["DELETE", "/v1/users/:id/credentials/:credId"],
      ["GET", "/v1/auth/passkey/generate-register-options"],
      ["POST", "/v1/auth/passkey/verify-registration"],
      ["POST", "/v1/auth/passkey/update-passkey"],
      ["POST", "/v1/auth/passkey/delete-passkey"],
      ["GET", "/v1/auth/passkey/list-user-passkeys"],
      ["HEAD", "/v1/auth/passkey/list-user-passkeys"],
      ["HEAD", "/v1/auth/passkey/generate-register-options"],
    ] as const;
    for (const [method, path] of guarded) expect(credentialDecision(method, path), path).toBe("guard");
  });

  it("leaves reads, sign-in, and passkey authentication open", () => {
    const open = [
      ["GET", "/v1/users/:id/credentials"],
      ["HEAD", "/v1/users/:id/credentials"],
      ["POST", "/v1/auth/sign-in"],
      ["POST", "/v1/devices/:id/unlock"],
      ["POST", "/v1/devices/11111111-1111-4111-8111-111111111111/unlock"],
      ["POST", "/v1/devices"],
      ["POST", "/v1/devices/:id/revoke"],
      ["GET", "/v1/auth/passkey/generate-authenticate-options"],
      ["POST", "/v1/auth/passkey/verify-authentication"],
      ["HEAD", "/v1/me"],
      ["GET", "/v1/me"],
    ] as const;
    for (const [method, path] of open) expect(credentialDecision(method, path), path).toBe("open");
  });

  it("treats an unknown path and an undeclared method as unknown, not a credential route", () => {
    const unknown = [
      ["POST", "/v1/auth/passkey/brand-new-mint"],
      ["GET", "/v1/auth/passkey/brand-new-mint"],
      ["POST", "/v1/users/:id/credentials/c/rotate"],
      // The removed device-session routes.
      ["POST", "/v1/auth/device-sessions"],
      ["POST", "/v1/auth/unlock"],
      ["GET", "/v1/no-such-route"],
      ["POST", "/v1/me"],
      ["ALL", "/v1/users/:id/pin"],
      ["ALL", "/v1/not-mounted"],
    ] as const;
    for (const [method, path] of unknown) expect(credentialDecision(method, path), path).toBe("unknown");
  });

  it('does not answer open for credentialDecision("ALL", "/v1/*")', () => {
    expect(credentialDecision("ALL", "/v1/*")).toBe("unknown");
    expect(credentialDecision("ALL", "/v1/auth/*")).toBe("unknown");
    // A real method is declared on this path, so an undeclared verb is refused.
    // It must not be open just because middleware is mounted here as ALL.
    expect(credentialDecision("ALL", "/v1/auth/sign-in")).toBe("refuse");
    expect(credentialDecision("ALL", "/v1/users/:id/credentials")).toBe("unknown");
  });

  it("refuses a method that a known auth path does not list", () => {
    expect(credentialDecision("POST", "/v1/auth/get-session")).toBe("refuse");
    expect(credentialDecision("GET", "/v1/auth/sign-in")).toBe("refuse");
    expect(credentialDecision("HEAD", "/v1/auth/sign-in")).toBe("refuse");
  });
});

describe("route classification startup check", () => {
  it("buildApp accepts the real router and throws when a route has no class", () => {
    const app = stubApp();
    expect(() => assertRoutesClassified(app.routes, FORWARDED_AUTH_ROUTES)).not.toThrow();
    expect(() =>
      assertRoutesClassified(
        [...app.routes, { method: "PUT", path: "/v1/new-thing" }],
        FORWARDED_AUTH_ROUTES,
      ),
    ).toThrow("Unclassified route: PUT /v1/new-thing");
    expect(() =>
      assertRoutesClassified(
        [...app.routes, { method: "ALL", path: "/v1/users/:id/pin" }],
        FORWARDED_AUTH_ROUTES,
      ),
    ).toThrow("Unclassified route: ALL /v1/users/:id/pin");
  });
});

describe("canManageCredentials", () => {
  it("allows only a full user session", () => {
    expect(isDeny(canManageCredentials(user()))).toBe(false);
    expect(isDeny(canManageCredentials(user({ scopedDown: true })))).toBe(true);
    expect(isDeny(canManageCredentials({ kind: "anonymous" }))).toBe(true);
    const device: Principal = {
      kind: "device",
      principalId: "device-1",
      label: "device",
      deviceId: "device-1",
      credentialId: "credential-1",
      truckId: "truck-1",
      displayName: "tablet",
      scopes: ["users:write"],
      expiresAt: new Date(),
    };
    expect(isDeny(canManageCredentials(device))).toBe(true);
    const token: Principal = {
      kind: "token",
      principalId: "principal-1",
      label: "user",
      issuer: "https://idp.example.test",
      subject: "user-1",
      clientId: "fleet-web",
      displayName: "user-1",
      scopes: ["users:write"],
      expiresAt: new Date(),
    };
    expect(isDeny(canManageCredentials(token))).toBe(true);
  });
});
