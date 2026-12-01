import { hasScope, isScope, type Scope } from "./scopes.js";

// Which records of one resource a caller may touch: every record under the plain
// scope, otherwise only their own under its :self form, otherwise none.
//
// Using the answer:
// - A list under "own" is filtered, never refused. "none" is a refusal.
// - A single record outside the reach is a 404, the same as a record that does
//   not exist, so canRead answers with inReach.
// - "own" with no link matches no record. A query must then carry a condition
//   that is always false: leaving the condition out would return every record,
//   and comparing a null link with an unassigned record would match it. inReach
//   and reachFilter handle both.

export type PlainScope = Exclude<Scope, `${string}:self`>;

// The part of a principal that reach reads. Core does not know how one is resolved.
export type ReachPrincipal =
  | { kind: "user" | "token"; scopes: readonly string[]; driverProfileId?: string }
  | { kind: "device"; scopes: readonly string[]; truckId: string }
  | { kind: "anonymous" };

export type Reach =
  | { kind: "all" }
  | { kind: "own"; driverProfileId: string | null; truckId: string | null }
  | { kind: "none" };

export function reachOf(principal: ReachPrincipal, plain: PlainScope): Reach {
  // A :self name passed as the plain one would answer "all" to a :self holder.
  if (plain.endsWith(":self")) throw new Error(`reachOf takes the plain scope, not ${plain}`);
  if (!("scopes" in principal)) return { kind: "none" };
  if (hasScope(principal.scopes, plain)) return { kind: "all" };
  const self = `${plain}:self`;
  if (!isScope(self) || !hasScope(principal.scopes, self)) return { kind: "none" };
  // A device links to its truck, anyone else to at most a driver profile.
  if (principal.kind === "device") return { kind: "own", driverProfileId: null, truckId: principal.truckId };
  return { kind: "own", driverProfileId: principal.driverProfileId || null, truckId: null };
}

// Who a record belongs to. A trip with a team names both drivers.
export type RecordOwners = {
  driverProfileIds: ReadonlyArray<string | null>;
  truckId: string | null;
};

export function inReach(reach: Reach, owners: RecordOwners): boolean {
  if (reach.kind !== "own") return reach.kind === "all";
  if (reach.driverProfileId !== null && owners.driverProfileIds.includes(reach.driverProfileId)) return true;
  return reach.truckId !== null && reach.truckId === owners.truckId;
}

// Builds a list filter. Every case has to be supplied, "nothing" included. A
// principal links to a driver profile or to a truck, never both.
export function reachFilter<F>(
  reach: Reach,
  to: {
    all: () => F;
    nothing: () => F;
    driver: (driverProfileId: string) => F;
    truck: (truckId: string) => F;
  },
): F {
  if (reach.kind === "all") return to.all();
  if (reach.kind === "none") return to.nothing();
  if (reach.driverProfileId !== null) return to.driver(reach.driverProfileId);
  if (reach.truckId !== null) return to.truck(reach.truckId);
  return to.nothing();
}
