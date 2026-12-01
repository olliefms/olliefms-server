import { describe, expect, it } from "vitest";
import type { SignedIn } from "../../src/core/auth/principal.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { Problem } from "../../src/http/problems.js";
import { assertCanManageServiceAccount } from "../../src/policy/accounts.js";

// The admin API's rule for a service account (src/policy/accounts.ts): the
// caller covers every scope it has, except one only a service account holds.

const PREFIX = "olliefms:";

const caller = (scopes: readonly Scope[]): SignedIn => ({
  kind: "token",
  principalId: "p-caller",
  label: "user",
  issuer: "builtin",
  subject: "s",
  clientId: "c",
  displayName: "caller",
  scopes: [...scopes],
  expiresAt: new Date(Date.now() + 60_000),
});

function refusal(fn: () => void): Problem {
  try {
    fn();
  } catch (err) {
    if (err instanceof Problem) return err;
    throw err;
  }
  throw new Error("not refused");
}

describe("assertCanManageServiceAccount", () => {
  it("allows a caller that covers every scope, a plain scope covering its :self form", () => {
    const p = caller([SCOPE.systemAdmin, SCOPE.tripsRead, SCOPE.stopsRead]);
    expect(() =>
      assertCanManageServiceAccount(p, [SCOPE.tripsRead, SCOPE.stopsReadSelf], PREFIX),
    ).not.toThrow();
  });

  it("names the first scope the caller lacks", () => {
    const p = caller([SCOPE.systemAdmin, SCOPE.tripsRead]);
    const problem = refusal(() =>
      assertCanManageServiceAccount(p, [SCOPE.tripsRead, SCOPE.payWrite, SCOPE.ratesWrite], PREFIX),
    );
    expect(problem.status).toBe(403);
    expect(problem.slug).toBe("insufficient_scope");
    expect(JSON.stringify(problem)).toContain("olliefms:pay:write");
  });

  it("asks nothing beyond the route's system:admin for a service-account-only scope", () => {
    expect(() =>
      assertCanManageServiceAccount(caller([SCOPE.systemAdmin]), [SCOPE.positionsWrite], PREFIX),
    ).not.toThrow();
  });

  it("refuses a device whatever it holds", () => {
    const device = {
      kind: "device",
      principalId: "d",
      deviceId: "d",
      truckId: "t",
      credentialId: "c",
      displayName: "truck",
      label: "device",
      scopes: [SCOPE.tripsRead],
      expiresAt: new Date(),
    } as unknown as SignedIn;
    expect(refusal(() => assertCanManageServiceAccount(device, [SCOPE.tripsRead], PREFIX)).status).toBe(403);
  });
});
