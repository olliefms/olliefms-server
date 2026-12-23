import type { SignedIn } from "../core/auth/principal.js";
import { inReach, type RecordOwners, reachOf } from "../core/auth/reach.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { RouteView } from "../routing/route.js";

// What a caller is shown of a trip's or a load's route (src/routing/route.ts).
// A trip's goes to whoever reads its stops, a load's to whoever reads the
// load. A trip's first leg starts where the trip before ended, whoever drove
// that one: the caller drives on from there (the trip's origin). How far along
// the truck is, is its position: canReadTruckOnTrip for a trip,
// canReadPositions for a load.

export const canReadTripRoute = (p: SignedIn, owners: RecordOwners) =>
  inReach(reachOf(p, SCOPE.stopsRead), owners);

// Without trips:read a trip's routed miles are left out, as suggestedMiles is:
// a driver is paid by the miles entered (CM12). What is left to the next stop
// stays, though just after a stop it is close to the leg's miles (LP5).
export function presentTripRoute(p: SignedIn, view: RouteView): RouteView {
  if (hasScope(p.scopes, SCOPE.tripsRead)) return view;
  return { ...view, legs: view.legs.map((l) => ({ ...l, miles: null })) };
}
