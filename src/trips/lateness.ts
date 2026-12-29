import { sql } from "drizzle-orm";
import { customer, load, loadStop } from "../db/schema/index.js";

// When a truck is late (docs/design/arrival-grace.md). Every answer of late or
// on time goes through here, so that none disagrees: the trip, notices, the
// needs-attention list, plans, bonuses and the company's figures.
//
// A truck is late when it comes after the end of the booked window (or the set
// time) by more than the stop's grace. How late is always counted from the
// booked time, never from the end of the grace.

export type GraceSource = "stop" | "load" | "customer";
export type ArrivalGrace = { minutes: number; source: GraceSource | null };

// The first one set wins; 0 is set, and means none.
export function graceOf(own: {
  stop: number | null;
  load: number | null;
  customer: number | null;
}): ArrivalGrace {
  for (const source of ["stop", "load", "customer"] as const) {
    const minutes = own[source];
    if (minutes !== null) return { minutes, source };
  }
  return { minutes: 0, source: null };
}

// The same in SQL, of a row where the three tables are joined.
export const graceMinutes = sql<number>`coalesce(${loadStop.arrivalGraceMinutes}, ${load.arrivalGraceMinutes}, ${customer.arrivalGraceMinutes}, 0)`;

// How many minutes late this is; 0 within the grace.
export function minutesLate(due: Date, at: Date, grace: number): number {
  const past = Math.round((at.getTime() - due.getTime()) / 60_000);
  return past > grace && past > 0 ? past : 0;
}

type Judged = {
  plannedStart: Date | null;
  plannedEnd: Date | null;
  actualArrival: Date | null;
  actualDeparture: Date | null;
  grace: ArrivalGrace;
};

export const dueOf = (s: Pick<Judged, "plannedStart" | "plannedEnd">) => s.plannedEnd ?? s.plannedStart;

// An arrival at the very moment of the departure is taken for one nobody saw:
// most are moved from v2, which often knew only when a truck left. It is neither
// late nor on time (AG10).
export const arrivalSeen = (s: Pick<Judged, "actualArrival" | "actualDeparture">) =>
  s.actualArrival !== null && s.actualArrival.getTime() !== s.actualDeparture?.getTime();

// Null while either time is missing.
export function arrivedLate(s: Judged): number | null {
  const due = dueOf(s);
  return due && s.actualArrival && arrivalSeen(s) ? minutesLate(due, s.actualArrival, s.grace.minutes) : null;
}
