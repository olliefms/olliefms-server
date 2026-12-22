import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerEventVisibility } from "../events/policy.js";
import { HOURS_KIND, type HoursRow } from "../hos/store.js";
import type { PlanWarning } from "../hos/trip.js";
import type { TripRecord } from "../trips/store.js";
import { fields, internal, present } from "./present.js";
import { canReadTrip, ownersOfTrip, tripReach } from "./trips.js";

// Who may read and enter drivers' hours. hos:read and hos:write reach every
// driver; their :self forms the caller as a driver, or for a truck device the
// drivers seated in its truck now (`own`, from src/hos/store.ts ownDriverIds).

export const readsAllHours = (p: SignedIn) => hasScope(p.scopes, SCOPE.hosRead);
export const mayReadHours = (p: SignedIn, driverId: string, own: readonly string[]) =>
  readsAllHours(p) || (hasScope(p.scopes, SCOPE.hosReadSelf) && own.includes(driverId));
export const mayEnterHours = (p: SignedIn, driverId: string, own: readonly string[]) =>
  hasScope(p.scopes, SCOPE.hosWrite) || (hasScope(p.scopes, SCOPE.hosWriteSelf) && own.includes(driverId));

// A trip's plan shows the trip's stops and its drivers' hours, so it needs
// the trip, its stops and the hours alike.
export const canPlanTrip = (p: SignedIn, row: TripRecord) =>
  [tripReach(p), reachOf(p, SCOPE.stopsRead), reachOf(p, SCOPE.hosRead)].every((reach) =>
    inReach(reach, ownersOfTrip(row)),
  );

// A plan waits for trips the caller may have no part in: another driver's,
// or their own driver's in another truck. When they end shows; which they
// are shows only to someone who can read them, and what is said of them,
// which may be about their drivers' hours, to someone who could plan them.
export const presentEarlierTrip = (p: SignedIn, row: TripRecord) =>
  canReadTrip(p, row) ? { tripId: row.id, tripNumber: row.tripNumber } : { tripId: null, tripNumber: null };
export const presentWarning = (p: SignedIn, w: PlanWarning) => ({
  code: w.code,
  message: w.about && !canPlanTrip(p, w.about) ? "About a trip finished first, or one under way" : w.message,
});

export type HoursView = {
  id: string;
  driverId: string;
  asOf: string;
  status: string;
  driveMinutes: number;
  windowMinutes: number;
  cycleMinutes: number;
  breakMinutes: number | null;
  restingSince: string | null;
  recapMinutes: number[];
  split: {
    endedAt: string;
    minutes: number;
    sleeper: boolean;
    drivenMinutes: number | null;
    countedInWindow: boolean;
  } | null;
  source: string;
  notes: string | null;
  createdBy: string;
  createdAt: string;
};
const SHOWN = fields<HoursView>()(
  "id",
  "driverId",
  "asOf",
  "status",
  "driveMinutes",
  "windowMinutes",
  "cycleMinutes",
  "breakMinutes",
  "restingSince",
  "recapMinutes",
  "split",
  "source",
  "notes",
  "createdBy",
  "createdAt",
);
const NOTHING = fields<HoursView>()();

// A writer is answered with what it entered, whether or not it may read hours.
export const presentHours = (p: SignedIn, row: HoursRow, own: readonly string[], wrote = false) =>
  present(
    internal<HoursView>({
      id: row.id,
      driverId: row.driverId,
      asOf: row.asOf.toISOString(),
      status: row.status,
      driveMinutes: row.driveMinutes,
      windowMinutes: row.windowMinutes,
      cycleMinutes: row.cycleMinutes,
      breakMinutes: row.breakMinutes,
      restingSince: row.restingSince?.toISOString() ?? null,
      recapMinutes: row.recapMinutes,
      split:
        row.splitEndedAt === null || row.splitMinutes === null
          ? null
          : {
              endedAt: row.splitEndedAt.toISOString(),
              minutes: row.splitMinutes,
              sleeper: row.splitSleeper === true,
              drivenMinutes: row.splitDrivenMinutes,
              countedInWindow: row.splitCounted === true,
            },
      source: row.source,
      notes: row.notes,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
    }),
    wrote || mayReadHours(p, row.driverId, own) ? SHOWN : NOTHING,
  );

registerEventVisibility(HOURS_KIND, (p, e) => {
  if (p.kind === "anonymous") return false;
  const reach = reachOf(p, SCOPE.hosRead);
  if (reach.kind !== "own") return reach.kind === "all";
  const owners = (e.payload as { owners?: { driverIds?: string[]; truckId?: string | null } } | null)?.owners;
  return inReach(reach, { driverProfileIds: owners?.driverIds ?? [], truckId: owners?.truckId ?? null });
});
