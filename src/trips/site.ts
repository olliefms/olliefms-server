import { type Booking, etaOpensAt, facilityIssues, hoursServiceOf } from "../facilities/hours.js";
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
