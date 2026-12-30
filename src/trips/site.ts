import { type Booking, etaOpensAt, facilityIssues, hoursServiceOf } from "../facilities/hours.js";
import { dueOf, minutesLate } from "./lateness.js";
import type { TripStopRecord } from "./store.js";

// A trip stop against its facility's hours and appointment rule. Read by the
// trip's view, the running-late notice and dispatch, so all say the same.

// A stop's booking, as src/facilities/hours.ts asks for it.
export const bookingOf = (s: TripStopRecord): Booking => ({
  service: hoursServiceOf(s.type),
  kind: s.appointmentKind,
  start: s.plannedStart,
  end: s.plannedEnd,
});

// When the facility next opens, for a stop not reached yet whose ETA finds it
// closed; null otherwise.
export const closedAtEta = (s: TripStopRecord): number | null =>
  s.actualArrival || s.skippedAt || s.type === "waypoint" ? null : etaOpensAt(s.site, bookingOf(s), s.eta);

// What is booked at a stop not reached yet that its facility does not take.
export const stopIssues = (s: TripStopRecord) =>
  s.actualArrival || s.skippedAt || s.type === "waypoint" ? [] : facilityIssues(s.site, bookingOf(s));

// Minutes past the appointment the ETA puts a stop not reached yet, less than 0
// when it is early; null when it has no ETA or appointment, or is reached.
export function pastDueMinutes(s: TripStopRecord): number | null {
  const due = dueOf(s);
  if (!due || !s.eta || s.actualArrival || s.skippedAt) return null;
  return Math.round((s.eta.getTime() - due.getTime()) / 60_000);
}

// The same, 0 when that is not late (src/trips/lateness.ts).
export function runningLateMinutes(s: TripStopRecord): number | null {
  const due = dueOf(s);
  return pastDueMinutes(s) === null || !due || !s.eta ? null : minutesLate(due, s.eta, s.grace.minutes);
}

// When the facility opens for a truck that misses its appointment and finds the
// gate shut, if it can't be served before it is late.
export function lateToOpen(s: TripStopRecord): number | null {
  const due = dueOf(s);
  if (!due || (pastDueMinutes(s) ?? 0) <= 0) return null;
  const opens = closedAtEta(s);
  return opens !== null && minutesLate(due, new Date(opens), s.grace.minutes) > 0 ? opens : null;
}
