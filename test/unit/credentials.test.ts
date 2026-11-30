import { describe, expect, it } from "vitest";
import { buildApp, FORWARDED_AUTH_ROUTES } from "../../src/app.js";
import type { Principal } from "../../src/auth/principal.js";
import { mintedByDevice, withMintedBy } from "../../src/auth/provenance.js";
import {
  assertRoutesClassified,
  canManageCredentials,
  credentialDecision,
} from "../../src/policy/credentials.js";
import { isDeny } from "../../src/policy/types.js";

const user = (over: Partial<Extract<Principal, { kind: "user" }>> = {}): Principal => ({
  kind: "user",
  userId: "user-1",
  sessionId: "session-1",
  roles: ["owner"],
  scopes: ["users:write"],
  scopedDown: false,
  ...over,
});

describe("credential route decision", () => {
  it("guards the registered mint and remove routes, including hono templates", () => {
    const guarded = [
      ["POST", "/v1/auth/device-sessions"],
      ["POST", "/v1/users/11111111-1111-4111-8111-111111111111/api-keys"],
      ["POST", "/v1/users/:id/api-keys"],
      ["DELETE", "/v1/users/:id/api-keys/:keyId"],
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
      ["GET", "/v1/users/:id/api-keys"],
      ["GET", "/v1/users/:id/credentials"],
      ["HEAD", "/v1/users/:id/credentials"],
      ["POST", "/v1/auth/sign-in"],
      ["POST", "/v1/auth/unlock"],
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
      ["POST", "/v1/users/:id/api-keys/rotate"],
      ["POST", "/v1/auth/device-sessions/extra"],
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
    expect(credentialDecision("ALL", "/v1/auth/device-sessions")).toBe("refuse");
    expect(credentialDecision("ALL", "/v1/users/:id/api-keys")).toBe("unknown");
    expect(credentialDecision("ALL", "/v1/users/:id/api-keys/*")).toBe("unknown");
  });

  it("refuses a method that a known auth path does not list", () => {
    expect(credentialDecision("POST", "/v1/auth/get-session")).toBe("refuse");
    expect(credentialDecision("GET", "/v1/auth/device-sessions")).toBe("refuse");
    expect(credentialDecision("HEAD", "/v1/auth/sign-in")).toBe("refuse");
  });
});

describe("route classification startup check", () => {
  it("buildApp accepts the real router and throws when a route has no class", () => {
    const app = buildApp({
      db: null as never,
      auth: { handler: () => new Response() } as never,
      config: {} as never,
      version: "test",
      eventBus: { subscribe: () => () => {} } as never,
      issueSession: async () => "",
      driverProfileIdFor: async () => null,
    });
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
    expect(isDeny(canManageCredentials(user(), false))).toBe(false);
    expect(isDeny(canManageCredentials(user({ scopedDown: true }), false))).toBe(true);
    expect(isDeny(canManageCredentials(user(), true))).toBe(true);
    expect(isDeny(canManageCredentials({ kind: "anonymous" }, false))).toBe(true);
    expect(
      isDeny(
        canManageCredentials(
          {
            kind: "apikey",
            userId: "user-1",
            apiKeyId: "key-1",
            roles: ["owner"],
            scopes: ["users:write"],
            scopedDown: false,
          },
          false,
        ),
      ),
    ).toBe(true);
  });
});

describe("mintedByDevice", () => {
  it("is set only inside the request that carries a device session", async () => {
    expect(mintedByDevice()).toBeUndefined();
    await withMintedBy("device-1", async () => {
      expect(mintedByDevice()).toBe("device-1");
    });
    expect(mintedByDevice()).toBeUndefined();
  });
});
