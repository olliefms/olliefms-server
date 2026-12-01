import { describe, expect, it } from "vitest";
import type { SignedIn } from "../../src/core/auth/principal.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { Problem } from "../../src/http/problems.js";
import { entitledScopes } from "../../src/idp/roles.js";
import { accountFieldMask, assertCanChangeAccount, assertNotSelf } from "../../src/policy/accounts.js";

// The admin API's decision on a change to a built-in account
// (src/policy/accounts.ts): a pure comparison of scopes, which the IdP
// computes from roles before it asks.

const PREFIX = "olliefms:";

const caller = (scopes: readonly Scope[], kind: "user" | "token" = "token"): SignedIn =>
  (kind === "token"
    ? {
        kind: "token",
        principalId: "p-caller",
        label: "user",
        issuer: "builtin",
        subject: "s",
        clientId: "c",
        displayName: "caller",
        scopes: [...scopes],
        expiresAt: new Date(Date.now() + 60_000),
      }
    : {
        kind: "user",
        principalId: "p-caller",
        userId: "p-caller",
        sessionId: "s",
        scopedDown: false,
        displayName: "caller",
        scopes: [...scopes],
        driverProfileId: "",
        expiresAt: new Date(Date.now() + 60_000),
      }) as SignedIn;

const owner = entitledScopes(["owner"], []);
const fleet = entitledScopes(["fleet_manager"], []);
const dispatcher = entitledScopes(["dispatcher"], []);
const driver = entitledScopes(["driver"], []);

// The refusal a decision throws, or null when it allows.
function refusal(run: () => void): Problem | null {
  try {
    run();
    return null;
  } catch (err) {
    if (err instanceof Problem) return err;
    throw err;
  }
}

const change = (p: SignedIn, before: readonly Scope[] | null, after: readonly Scope[], ownerChange = false) =>
  refusal(() => assertCanChangeAccount(p, { before, after, ownerChange }, PREFIX));

describe("assertCanChangeAccount (dominance)", () => {
  it("lets a fleet manager manage dispatchers, drivers and other fleet managers", () => {
    expect(change(caller(fleet), dispatcher, dispatcher)).toBeNull();
    expect(change(caller(fleet), driver, dispatcher)).toBeNull();
    expect(change(caller(fleet), fleet, fleet)).toBeNull();
    expect(change(caller(fleet), null, fleet)).toBeNull();
  });

  it("refuses a fleet manager anything about an owner, naming system:admin", () => {
    const before = change(caller(fleet), owner, owner);
    expect(before?.status).toBe(403);
    expect(before?.slug).toBe("insufficient_scope");
    expect(before?.extra.requiredScope).toBe("olliefms:system:admin");
    // Promoting to owner fails on the after side.
    expect(change(caller(fleet), fleet, owner)?.extra.requiredScope).toBe("olliefms:system:admin");
    // So does demoting one.
    expect(change(caller(fleet), owner, fleet)?.extra.requiredScope).toBe("olliefms:system:admin");
  });

  it("lets an owner do all of it", () => {
    expect(change(caller(owner), owner, fleet, true)).toBeNull();
    expect(change(caller(owner), null, owner, true)).toBeNull();
  });

  it("names the first scope a narrowed token lacks", () => {
    const narrowed = caller([SCOPE.usersWrite, SCOPE.tripsRead]);
    expect(change(narrowed, driver, driver)?.extra.requiredScope).toBe(`${PREFIX}${driver[0]}`);
  });

  it("counts a plain scope as covering its :self form", () => {
    expect(change(caller([SCOPE.tripsRead]), [SCOPE.tripsReadSelf], [SCOPE.tripsReadSelf])).toBeNull();
    expect(change(caller([SCOPE.tripsReadSelf]), [SCOPE.tripsRead], [])?.extra.requiredScope).toBe(
      "olliefms:trips:read",
    );
  });

  it("checks only the after side for a new account, and both for a change", () => {
    // A dispatcher-scoped caller may create a driver ...
    expect(change(caller(dispatcher), null, [SCOPE.tripsReadSelf])).toBeNull();
    // ... but not change someone who holds more than it does, even to less.
    expect(change(caller(dispatcher), fleet, [SCOPE.tripsReadSelf])).not.toBeNull();
  });

  it("asks system:admin for an owner change, whatever else is held", () => {
    const allButAdmin = owner.filter((s) => s !== SCOPE.systemAdmin);
    expect(change(caller(allButAdmin), [], [], true)?.extra.requiredScope).toBe("olliefms:system:admin");
  });

  it("refuses a device whatever it holds", () => {
    const device = { ...caller(owner), kind: "device", truckId: "t", deviceId: "d", credentialId: "c" };
    const refused = change(device as SignedIn, null, []);
    expect(refused?.status).toBe(403);
    expect(refused?.slug).toBe("forbidden");
  });
});

describe("assertNotSelf", () => {
  it("refuses a caller acting on its own principal with 409 cannot_disable_self", () => {
    const refused = refusal(() => assertNotSelf(caller(owner), "p-caller"));
    expect(refused?.status).toBe(409);
    expect(refused?.slug).toBe("cannot_disable_self");
    expect(refusal(() => assertNotSelf(caller(owner), "p-other"))).toBeNull();
  });
});

describe("accountFieldMask", () => {
  it("shows everything to users:read or users:write, and nothing otherwise", () => {
    expect(accountFieldMask(caller([SCOPE.usersRead])).has("email")).toBe(true);
    expect(accountFieldMask(caller([SCOPE.usersWrite])).has("scopes")).toBe(true);
    expect(accountFieldMask(caller([SCOPE.tripsRead])).size).toBe(0);
  });
});
