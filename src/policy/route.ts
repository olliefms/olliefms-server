import type { SignedIn } from "../core/auth/principal.js";
import { inReach, type RecordOwners, reachOf } from "../core/auth/reach.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { RoutedLeg } from "../routing/legs.js";
import type { RouteView } from "../routing/route.js";
import { canReadPositions } from "./positions.js";

// What a caller is shown of a trip's or a load's route (src/routing/route.ts).
// A trip's goes to whoever reads its stops, a load's to whoever reads the
// load. How far along the truck is, is its position, so it needs
// positions:read.

export const canReadTripRoute = (p: SignedIn, owners: RecordOwners) =>
  inReach(reachOf(p, SCOPE.stopsRead), owners);

export const showsTruckOnRoute = (p: SignedIn) => canReadPositions(p);

// A trip's first leg starts where the trip before ended, which is that trip's
// to tell: a driver whose trip it was not is not shown where that was.
// before: that trip's owners, null when there is none.
export function firstLegFor(p: SignedIn, legs: RoutedLeg[], before: RecordOwners | null): RoutedLeg[] {
  const [first, ...rest] = legs;
  if (!first || !before || canReadTripRoute(p, before)) return legs;
  return [{ ...first, from: null, miles: null, line: null, why: "no_previous_trip" }, ...rest];
}

// Without trips:read a trip's routed miles are left out, as suggestedMiles is:
// a driver is paid by the miles entered (CM12).
export function presentTripRoute(p: SignedIn, view: RouteView): RouteView {
  if (hasScope(p.scopes, SCOPE.tripsRead)) return view;
  return {
    ...view,
    truck: view.truck && { ...view.truck, milesToNextStop: null },
    legs: view.legs.map((l) => ({ ...l, miles: null })),
  };
}
