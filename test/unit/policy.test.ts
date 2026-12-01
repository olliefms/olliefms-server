import { describe, expect, it } from "vitest";
import { TRUCK_DEVICE_SCOPES } from "../../src/core/auth/deviceScopes.js";
import type { Principal } from "../../src/core/auth/principal.js";
import { ALL_SCOPES, SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { roleScopes } from "../../src/idp/roles.js";
import { fields, internal, present } from "../../src/policy/present.js";
import { scopeMask } from "../../src/policy/scopeMask.js";
import { assertMaskExcludesSensitive, SENSITIVE_FIELDS } from "../../src/policy/sensitive.js";
import { assertCanChangeUserCredentials, canReadUser, canWriteUser } from "../../src/policy/users.js";

type Trip = { id: string; status: string; notes: string; internal_notes: string };

type Load = {
  id: string;
  status: string;
  rate: number;
  lineItems: string[];
  driverPayRate: number;
  driverPay: number;
};

const LOAD_BASE = fields<Load>()("id", "status");
const RATE_FIELDS = ["rate", "lineItems"];
const PAY_FIELDS = ["driverPayRate", "driverPay"];
const GATED = [
  { scope: SCOPE.ratesRead, fields: fields<Load>()("rate", "lineItems") },
  { scope: SCOPE.payRead, fields: fields<Load>()("driverPayRate", "driverPay") },
];
const load = internal<Load>({
  id: "l1",
  status: "booked",
  rate: 2400,
  lineItems: ["linehaul"],
  driverPayRate: 0.6,
  driverPay: 480,
});

const seen = (held: readonly Scope[]) => Object.keys(present(load, scopeMask(held, LOAD_BASE, GATED))).sort();
const withBase = (...extra: string[]) => ["id", "status", ...extra].sort();

describe("presenter", () => {
  it("drops fields outside the mask", () => {
    const row = internal<Trip>({ id: "t1", status: "planned", notes: "n", internal_notes: "secret" });
    const out = present(row, fields<Trip>()("id", "status", "notes"));
    expect(out).toEqual({ id: "t1", status: "planned", notes: "n" });
    expect("internal_notes" in out).toBe(false);
  });
  it("catches a mask that leaks a sensitive field", () => {
    expect(SENSITIVE_FIELDS.users).toEqual(["email", "roles", "extraScopes"]);
    expect(() => assertMaskExcludesSensitive("users", new Set(["id", "email"]))).toThrow(/email/);
    expect(() => assertMaskExcludesSensitive("users", new Set(["id"]))).not.toThrow();
  });
});

describe("revenue and driver money field masks", () => {
  it("shows a dispatcher the rate fields and never the pay fields", () => {
    expect(seen(roleScopes("dispatcher"))).toEqual(withBase(...RATE_FIELDS));
  });

  it("shows a driver and a truck device neither", () => {
    expect(seen(roleScopes("driver"))).toEqual(withBase());
    expect(seen(TRUCK_DEVICE_SCOPES)).toEqual(withBase());
  });

  it("shows owner and fleet_manager both", () => {
    for (const role of ["owner", "fleet_manager"] as const) {
      expect(seen(roleScopes(role))).toEqual(withBase(...RATE_FIELDS, ...PAY_FIELDS));
    }
  });

  it("gates each field group on its own scope only", () => {
    expect(seen([SCOPE.ratesRead])).toEqual(withBase(...RATE_FIELDS));
    expect(seen([SCOPE.payRead])).toEqual(withBase(...PAY_FIELDS));
    expect(seen([SCOPE.ratesWrite, SCOPE.payWrite, SCOPE.loadsRead])).toEqual(withBase());
  });

  it("shows the base fields only to a principal with no scopes", () => {
    expect(seen([])).toEqual(withBase());
  });

  it("unmasks nothing for any :self scope", () => {
    expect(seen(ALL_SCOPES.filter((s) => s.endsWith(":self")))).toEqual(withBase());
    expect(() =>
      scopeMask([], LOAD_BASE, [{ scope: SCOPE.tripsReadSelf, fields: fields<Load>()("rate") }]),
    ).toThrow(/:self/);
  });

  it("refuses a field that is both base and gated, whoever asks", () => {
    const gated = [{ scope: SCOPE.ratesRead, fields: fields<Load>()("status") }];
    expect(() => scopeMask([], LOAD_BASE, gated)).toThrow(/status/);
    expect(() => scopeMask([SCOPE.ratesRead], LOAD_BASE, gated)).toThrow(/status/);
  });

  it("does not change the base set it was given", () => {
    scopeMask([SCOPE.ratesRead], LOAD_BASE, GATED);
    expect([...LOAD_BASE].sort()).toEqual(["id", "status"]);
  });
});

describe("changing an owner's credentials", () => {
  const base = { principalId: "p", label: "user" as const, displayName: "x", userId: "u1" };
  const session = (scopes: Scope[]): Exclude<Principal, { kind: "device" } | { kind: "anonymous" }> => ({
    ...base,
    kind: "user",
    sessionId: "s",
    scopes,
    scopedDown: false,
  });
  // Not a session, so never "its own account", even under the same id.
  const token = (scopes: Scope[]): Exclude<Principal, { kind: "device" } | { kind: "anonymous" }> => ({
    kind: "token",
    principalId: "u1",
    label: "user",
    issuer: "https://idp.example.test",
    subject: "u1",
    clientId: "fleet-web",
    displayName: "x",
    scopes,
    expiresAt: new Date(),
  });
  const check =
    (p: ReturnType<typeof session>, userId: string, owner: boolean, entitled: Scope[] = []) =>
    () =>
      assertCanChangeUserCredentials(p, { userId, owner, entitled }, "olliefms:");

  it("asks nothing more for a user who is not an owner", () => {
    expect(check(session([SCOPE.usersWrite]), "u2", false)).not.toThrow();
    expect(check(token([]), "u1", false)).not.toThrow();
  });

  it("asks for system:admin by name for an owner", () => {
    const others = ALL_SCOPES.filter((s) => s !== SCOPE.systemAdmin);
    for (const p of [session(others), token(others)]) {
      expect(check(p, "u2", true)).toThrow("olliefms:system:admin");
    }
    expect(check(session([SCOPE.systemAdmin]), "u2", true)).not.toThrow();
    expect(check(token([SCOPE.systemAdmin]), "u2", true)).not.toThrow();
  });

  it("exempts a user session on its own account, and no other kind of credential", () => {
    expect(check(session([]), "u1", true)).not.toThrow();
    expect(check(token([SCOPE.usersWrite]), "u1", true)).toThrow("olliefms:system:admin");
  });

  it("asks the caller to cover every scope the user holds, except on its own session", () => {
    const held = [SCOPE.usersRead, SCOPE.usersWrite, SCOPE.tripsRead];
    expect(check(session([SCOPE.usersWrite]), "u2", false, held)).toThrow("olliefms:users:read");
    expect(check(token([SCOPE.usersWrite, SCOPE.usersRead]), "u2", false, held)).toThrow(
      "olliefms:trips:read",
    );
    expect(check(session(held), "u2", false, held)).not.toThrow();
    // A plain scope covers its :self form.
    expect(check(session([SCOPE.tripsRead]), "u2", false, [SCOPE.tripsReadSelf])).not.toThrow();
    expect(check(session([]), "u1", false, held)).not.toThrow();
    expect(check(token([]), "u1", false, held)).toThrow("olliefms:users:read");
  });

  it("lets only a user session reach its own account without the user scopes", () => {
    expect(canReadUser(session([]), "u1")).toBe(true);
    expect(canWriteUser(session([]), "u1")).toBe(true);
    expect(canReadUser(token([]), "u1")).toBe(false);
    expect(canWriteUser(token([SCOPE.usersRead]), "u1")).toBe(false);
    expect(canReadUser(token([SCOPE.usersRead]), "u1")).toBe(true);
    expect(canWriteUser(token([SCOPE.usersWrite]), "u1")).toBe(true);
    expect(canReadUser(session([]), "u2")).toBe(false);
    expect(canWriteUser(session([SCOPE.usersRead]), "u2")).toBe(false);
  });
});
