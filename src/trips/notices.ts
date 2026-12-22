import { eq } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { tripStop } from "../db/schema/index.js";
import { dayAndTime } from "../facilities/hours.js";
import { uuidv7 } from "../ids.js";
import { formatInZone } from "../loads/time.js";
import { raiseNotification } from "../notifications/raise.js";
import { tenantTunables } from "../tenancy/settings.js";
import { closedAtEta, stopIssues } from "./site.js";
import type { TripRecord, TripStopRecord } from "./store.js";

// The notifications a trip write raises (R25): trip.dispatched and
// trip.changed for the trip's crew, stop.running_late for the office. Called by
// tripUpdated after the trip's event, with the trip before and after.

// A stop late again says so again only this long after the last time.
const LATE_AGAIN_MS = 3600_000;

const HOLDING = ["dispatched", "in_transit"];

const ownersOf = (t: TripRecord) => ({
  driverProfileIds: [t.driverId, t.coDriverId].filter((d): d is string => d !== null),
  truckId: t.truckId,
});

const stopName = (s: TripStopRecord) => s.label ?? s.loadStop?.label ?? s.place.name;

// What the crew would need to hear about: which stops, in which order, where
// and when. Actual times and ETAs are the crew's own news.
const plan = (t: TripRecord) =>
  JSON.stringify(
    t.stops.map((s) => [
      s.id,
      s.place.id,
      s.skippedAt !== null,
      s.plannedStart?.getTime(),
      s.plannedEnd?.getTime(),
    ]),
  );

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

export async function tripNotices(tx: Tx, was: TripRecord, now: TripRecord, at: Date): Promise<void> {
  const base = { tripId: now.id, tripNumber: now.tripNumber };
  const entity = { kind: "trip", id: now.id };
  if (!HOLDING.includes(was.status) && now.status === "dispatched" && now.dispatchedAt) {
    const first = now.stops.find((s) => s.skippedAt === null);
    raiseNotification(tx, {
      type: "trip.dispatched",
      entity,
      data: { ...base, firstStop: first ? stopName(first) : null },
      target: { kind: "trip", owners: ownersOf(now), who: "crew" },
      key: `trip.dispatched:${now.id}:${now.dispatchedAt.toISOString()}`,
    });
  } else if (HOLDING.includes(was.status)) {
    let change: string | null = null;
    if (now.status === "cancelled") change = now.cancelReason === "tonu" ? "tonu" : "cancelled";
    else if (now.status === "assigned") change = "undispatched";
    else if (HOLDING.includes(now.status) && plan(was) !== plan(now)) change = "stops";
    if (change) {
      raiseNotification(tx, {
        type: "trip.changed",
        entity,
        data: { ...base, change },
        // Those who had the trip: an undispatched or cancelled trip is theirs to hear about.
        target: { kind: "trip", owners: ownersOf(was), who: "crew" },
        key: `trip.changed:${now.id}:${uuidv7()}`,
      });
    }
  }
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
