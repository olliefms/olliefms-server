import { describe, expect, it } from "vitest";
import type { Principal } from "../../src/auth/principal.js";
import { canManageCredentials, credentialDecision } from "../../src/policy/credentials.js";
import { isDeny } from "../../src/policy/types.js";

const user = (over: Partial<Extract<Principal, { kind: "user" }>> = {}): Principal => ({
  kind: "user",
  userId: "user-1",
  sessionId: "session-1",
  roles: ["owner"],
  scopes: ["*"],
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
    ] as const;
    for (const [method, path] of guarded) expect(credentialDecision(method, path), path).toBe("guard");
  });

  it("leaves reads, sign-in, and passkey authentication open", () => {
    const open = [
      ["GET", "/v1/users/:id/api-keys"],
      ["GET", "/v1/users/:id/credentials"],
      ["POST", "/v1/auth/sign-in"],
      ["POST", "/v1/auth/unlock"],
      ["GET", "/v1/auth/passkey/generate-authenticate-options"],
      ["POST", "/v1/auth/passkey/verify-authentication"],
      ["GET", "/v1/auth/passkey/list-user-passkeys"],
      ["GET", "/v1/me"],
      ["ALL", "/v1/*"],
    ] as const;
    for (const [method, path] of open) expect(credentialDecision(method, path), path).toBe("open");
  });

  it("refuses an unregistered credential-shaped route", () => {
    expect(credentialDecision("POST", "/v1/auth/passkey/brand-new-mint")).toBe("refuse");
    expect(credentialDecision("GET", "/v1/auth/passkey/brand-new-mint")).toBe("refuse");
    expect(credentialDecision("POST", "/v1/users/:id/api-keys/rotate")).toBe("refuse");
    expect(credentialDecision("POST", "/v1/auth/device-sessions/extra")).toBe("refuse");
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
            scopes: ["*"],
            scopedDown: false,
          },
          false,
        ),
      ),
    ).toBe(true);
  });
});
