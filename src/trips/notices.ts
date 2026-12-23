import { eq } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { tripStop } from "../db/schema/index.js";
import { dayAndTime } from "../facilities/hours.js";
import { formatInZone } from "../loads/time.js";
import { raiseNotification } from "../notifications/raise.js";
import { tenantTunables } from "../tenancy/settings.js";
import { changesBetween, HOLDING, type PlanChange, type PlanChangeKind } from "./planChanges.js";
import { type Settled, settlePlans } from "./plans.js";
import { closedAtEta, stopIssues } from "./site.js";
import type { TripRecord, TripStopRecord } from "./store.js";

// The notifications a trip write raises (R25): trip.dispatched and
// trip.changed for the trip's crew, stop.running_late for the office. Called by
// tripUpdated after the trip's event, with the trip before and after.

// A stop late again says so again only this long after the last time.
const LATE_AGAIN_MS = 3600_000;

const ownersOf = (t: TripRecord) => ({
  driverProfileIds: [t.driverId, t.coDriverId].filter((d): d is string => d !== null),
  truckId: t.truckId,
});

const stopName = (s: TripStopRecord) => s.label ?? s.loadStop?.label ?? s.place.name;

// How many changes a notification tells of; the trip has the rest.
const TOLD = 10;

// A change as a notification carries it. Free text and pickup numbers stay in
// the trip: a push shows on a locked phone, and a number releases freight.
const UNSAID: readonly PlanChangeKind[] = ["trip_notes", "instructions", "reference"];
const told = (c: PlanChange) => (UNSAID.includes(c.what) ? { ...c, was: null, now: null } : c);

// Tells the crew what a new version of the trip means for each: a new trip, one
// that changed (and how), or one no longer theirs. Not whoever changed it.
export function crewNotices(tx: Tx, trip: Pick<TripRecord, "id" | "tripNumber">, s: Settled): void {
  const base = { tripId: trip.id, tripNumber: trip.tripNumber, version: s.version };
  const entity = { kind: "trip", id: trip.id };
  const ids = (p: Settled["now"] | null) =>
    p?.state === "under_way" ? p.drivers.map((d) => d.id).filter((id) => !s.by.includes(id)) : [];
  const to = (driverProfileIds: string[]) => ({
    kind: "trip" as const,
    owners: { driverProfileIds, truckId: null },
    who: "crew" as const,
  });
  const changed = (drivers: string[], change: string, changes: PlanChange[] = []) => {
    if (!drivers.length) return;
    raiseNotification(tx, {
      type: "trip.changed",
      entity,
      data: { ...base, change, changes: changes.slice(0, TOLD).map(told), changeCount: changes.length },
      target: to(drivers),
      key: `trip.changed:${trip.id}:${s.version}:${change}`,
    });
  };
  const [had, have] = [ids(s.was), ids(s.now)];
  const fresh = have.filter((d) => !had.includes(d));
  if (fresh.length) {
    raiseNotification(tx, {
      type: "trip.dispatched",
      entity,
      data: { ...base, firstStop: s.now.stops.find((x) => !s.behind.has(x.id))?.name ?? null },
      target: to(fresh),
      key: `trip.dispatched:${trip.id}:${s.version}`,
    });
  }
  if (!s.was) return;
  if (s.now.state !== "under_way") {
    // Those who had the trip: one taken back or cancelled is theirs to hear about.
    changed(had, s.now.state === "taken_back" ? "undispatched" : s.now.state);
    return;
  }
  changed(
    had.filter((d) => !have.includes(d)),
    "reassigned",
  );
  const changes = changesBetween(s.was, s.now, s.behind);
  if (!changes.length) return;
  const stops = changes.some((c) => c.stopId !== null || c.what === "stop_order");
  changed(
    had.filter((d) => have.includes(d)),
    stops ? "stops" : "details",
    changes,
  );
}

// Minutes past the appointment's end (or the set time) the ETA puts a stop not
// reached yet; null when it has none or is reached.
export function runningLateMinutes(s: TripStopRecord): number | null {
  const due = s.plannedEnd ?? s.plannedStart;
  if (!due || !s.eta || s.actualArrival || s.skippedAt) return null;
  return Math.round((s.eta.getTime() - due.getTime()) / 60_000);
}

// What dispatch says of stops their facilities won't take as booked (FD10): a
// warning, never a refusal.
export function facilityWarnings(t: TripRecord): string[] {
  return t.stops.flatMap((s) => {
    const issues = stopIssues(s);
    const where = `Stop ${s.position} (${stopName(s)})`;
    const out: string[] = [];
    if (issues.includes("closed") && s.plannedStart) {
      out.push(`${where}: booked for ${dayAndTime(s.plannedStart.getTime(), s.zone)}, when it is closed`);
    }
    if (issues.includes("appointment_required")) {
      out.push(`${where}: takes trucks by appointment only, and none is booked`);
    }
    return out;
  });
}

export async function tripNotices(
  tx: Tx,
  was: TripRecord,
  now: TripRecord,
  actor: SignedIn | { kind: "system" },
  at: Date,
): Promise<void> {
  const base = { tripId: now.id, tripNumber: now.tripNumber };
  const entity = { kind: "trip", id: now.id };
  for (const settled of await settlePlans(tx, was, now, actor, at)) crewNotices(tx, now, settled);
  if (!HOLDING.includes(now.status)) return;
  const threshold = (await tenantTunables(tx)).runningLateMinutes;
  for (const s of now.stops) {
    const before = was.stops.find((b) => b.id === s.id);
    const moved =
      before !== undefined &&
      ((before.plannedEnd ?? before.plannedStart)?.getTime() ?? null) !==
        ((s.plannedEnd ?? s.plannedStart)?.getTime() ?? null);
    const late = runningLateMinutes(s);
    // A few minutes late is a night late when the gate closes first (FD9).
    const opens = late !== null && late > 0 ? closedAtEta(s) : null;
    const isLate = late !== null && (late >= threshold || opens !== null);
    let flagged = s.lateNotifiedAt;
    if (flagged && moved) {
      // A new appointment: the stop may notify again at once.
      await tx
        .update(tripStop)
        .set({ lateNotifiedAt: null, lateRecovered: false, lateClosed: false })
        .where(eq(tripStop.id, s.id));
      flagged = null;
    }
    if (!isLate) {
      if (flagged && !s.lateRecovered)
        await tx.update(tripStop).set({ lateRecovered: true }).where(eq(tripStop.id, s.id));
      continue;
    }
    // Late again after being back under: said again, at most once an hour, so
    // an ETA going back and forth doesn't call the office each time. Said again
    // at once, too, the first time it slips past closing: hours late became days.
    const nowClosed = opens !== null && !s.lateClosed;
    const again = s.lateRecovered && flagged && at.getTime() - flagged.getTime() >= LATE_AGAIN_MS;
    if (flagged && !nowClosed && !again) continue;
    await tx
      .update(tripStop)
      .set({ lateNotifiedAt: at, lateRecovered: false, lateClosed: opens !== null })
      .where(eq(tripStop.id, s.id));
    raiseNotification(tx, {
      type: "stop.running_late",
      entity,
      data: {
        ...base,
        stopId: s.id,
        stopName: stopName(s),
        lateMinutes: late,
        eta: s.eta?.toISOString() ?? null,
        opensAt: opens === null ? null : formatInZone(new Date(opens), s.zone),
        appointmentRequired: s.site.appointmentRequired === true,
      },
      target: { kind: "trip", owners: ownersOf(now), who: "office" },
      key: `stop.running_late:${s.id}:${at.toISOString()}`,
    });
  }
}
