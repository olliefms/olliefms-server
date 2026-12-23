import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { PositionSource, position, TripStatus } from "../db/schema/index.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { fields, internal, present } from "./present.js";
import { type Deny, deny } from "./types.js";

// Who may send and read positions (ADR 0001 section 10.2). positions:write is
// for telematics integrations (service accounts only) and names the truck or
// driver of every point. positions:write:self reports the caller's own: a truck
// device its truck, a driver their own driver profile (and, from the seat
// history, the truck they sat in); a :self caller never names a truck or
// driver. Reading needs positions:read, which reaches every truck and driver.
// positions:read:self reads one thing: where the truck of the caller's own trip
// is now, while that trip is under way (docs/design/driver-live-position.md).
// History is never read under it.

type PositionRow = typeof position.$inferSelect;

export type PositionWrite =
  | { source: Exclude<PositionSource, "integration">; truckId: string | null; driverId: string | null }
  | { source: "integration" };

// How the caller's points are attributed. namesSubject: some point names a
// truckId or driverId.
export function positionWriteAs(
  p: SignedIn,
  namesSubject: boolean,
): PositionWrite | (Deny & { status: 403 | 422 }) {
  if (hasScope(p.scopes, SCOPE.positionsWrite)) return { source: "integration" };
  if (!hasScope(p.scopes, SCOPE.positionsWriteSelf)) {
    return {
      ...deny(`Sending positions requires scope ${SCOPE.positionsWrite} or ${SCOPE.positionsWriteSelf}`),
      status: 403,
    };
  }
  if (namesSubject) {
    return {
      ...deny(
        `With ${SCOPE.positionsWriteSelf} the points are the caller's own; leave truckId and driverId out`,
      ),
      status: 422,
    };
  }
  if (p.kind === "device") return { source: "device", truckId: p.truckId, driverId: null };
  if (p.driverProfileId) return { source: DRIVER_KIND, truckId: null, driverId: p.driverProfileId };
  return { ...deny("The caller has no driver profile to report a position for"), status: 422 };
}

export const canReadPositions = (p: SignedIn) => hasScope(p.scopes, SCOPE.positionsRead);

// The trips whose truck a :self reader is shown.
export const UNDER_WAY: readonly TripStatus[] = ["dispatched", "in_transit"];

// Whether the caller is shown where this trip's truck is now; without
// positions:read, only what latestOnTrip (src/positions/store.ts) finds. A truck device
// needs no scope to read for its own truck's trip: it is what sends those
// positions (positions:write:self), so one enrolled earlier is shown them too.
export function canReadTruckOnTrip(
  p: SignedIn,
  trip: { status: TripStatus; driverId: string | null; coDriverId: string | null; truckId: string | null },
): boolean {
  if (canReadPositions(p)) return true;
  if (!UNDER_WAY.includes(trip.status)) return false;
  if (p.kind === "device") return hasScope(p.scopes, SCOPE.positionsWriteSelf) && p.truckId === trip.truckId;
  return inReach(reachOf(p, SCOPE.positionsRead), {
    driverProfileIds: [trip.driverId, trip.coDriverId],
    truckId: trip.truckId,
  });
}

export type PositionView = {
  id: string;
  truckId: string | null;
  driverId: string | null;
  recordedAt: string;
  receivedAt: string;
  lat: number;
  lng: number;
  accuracyMeters: number | null;
  headingDegrees: number | null;
  speedMph: number | null;
  odometerMiles: number | null;
  source: PositionSource;
};

const SHOWN = fields<PositionView>()(
  "id",
  "truckId",
  "driverId",
  "recordedAt",
  "receivedAt",
  "lat",
  "lng",
  "accuracyMeters",
  "headingDegrees",
  "speedMph",
  "odometerMiles",
  "source",
);
const NOTHING = fields<PositionView>()();

type PositionLike = Omit<PositionRow, "id" | "reportedBy" | "recordedAt" | "receivedAt"> & {
  id: number | string;
  recordedAt: Date | string;
  receivedAt: Date | string;
};

const iso = (d: Date | string) => (d instanceof Date ? d : new Date(d)).toISOString();

// ofOwnTrip: found by latestOnOwnTrips, which keeps to the caller's own trips.
export const presentPosition = (p: SignedIn, row: PositionLike, ofOwnTrip = false) =>
  present(
    internal<PositionView>({
      id: String(row.id),
      truckId: row.truckId,
      driverId: row.driverId,
      recordedAt: iso(row.recordedAt),
      receivedAt: iso(row.receivedAt),
      lat: row.lat,
      lng: row.lng,
      accuracyMeters: row.accuracyMeters,
      headingDegrees: row.headingDegrees,
      speedMph: row.speedMph,
      odometerMiles: row.odometerMiles === null ? null : Number(row.odometerMiles),
      source: row.source,
    }),
    canReadPositions(p) || (ofOwnTrip && hasScope(p.scopes, SCOPE.positionsReadSelf)) ? SHOWN : NOTHING,
  );
