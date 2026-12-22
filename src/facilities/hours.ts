import {
  type FacilityHours,
  type FacilityWindow,
  type StopType,
  WEEKDAYS,
  type Weekday,
} from "../db/schema/index.js";
import { formatInZone, instantOf, wallClockMs } from "../loads/time.js";

// When a facility is open, worked out from its hours (decisions FD1 to FD5).
// Pure, with no clock of its own: the planner (src/hos/trip.ts), the trip and
// load views and the running-late notice all ask here, so they never disagree.

const DAY = 86_400_000;
// How far ahead of an ETA an opening is looked for, and how much is worked out
// at a time where the end is a caller's own date.
const LOOK_AHEAD = 21 * DAY;

// What of a facility bears on when a truck is served there. zone: the
// facility's own, which its hours are in, else the stop's.
export type Site = { hours: FacilityHours | null; appointmentRequired: boolean | null; zone: string };

// Which hours apply: a pickup's (shipping), a delivery's (receiving), or for
// any other stop all of them.
export type HoursService = StopType | null;
export const hoursServiceOf = (type: string | null | undefined): HoursService =>
  type === "pickup" || type === "delivery" ? type : null;

// From start up to, not including, end. Openings that touch are one.
export type Opening = { start: number; end: number };

const minutesOf = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
const applies = (w: FacilityWindow, service: HoursService) =>
  service === null || w.for === undefined || w.for === service;

// The openings that end after `from` and start by `to`, in order. Null when
// the hours are not known: none given, or none for this service on any day.
// Every day between is worked out, so the caller bounds the two: for dates as
// people typed them there is firstOpening.
export function openings(
  site: Pick<Site, "hours" | "zone">,
  service: HoursService,
  from: number,
  to: number,
): Opening[] | null {
  const { hours, zone } = site;
  const weekly = hours?.weekly.filter((w) => applies(w, service)) ?? [];
  if (!hours || !weekly.length) return null;
  const byDay = new Map<Weekday, FacilityWindow[]>(
    WEEKDAYS.map((d) => [d, weekly.filter((w) => w.days.includes(d))]),
  );
  const special = new Map(
    hours.exceptions.map((e) => [e.date, e.windows.filter((w) => applies(w, service))]),
  );
  const out: Opening[] = [];
  // The day before too: a night window runs on into the next day.
  const first = Math.floor(wallClockMs(from, zone) / DAY) * DAY - DAY;
  const last = wallClockMs(to, zone);
  for (let day = first; day <= last; day += DAY) {
    const date = new Date(day);
    // getUTCDay counts from Sunday, WEEKDAYS from Monday.
    const weekday = WEEKDAYS[(date.getUTCDay() + 6) % 7] as Weekday;
    const windows = special.get(date.toISOString().slice(0, 10)) ?? byDay.get(weekday) ?? [];
    const spans = windows
      .map((w) => {
        const opens = minutesOf(w.opens);
        const closes = minutesOf(w.closes);
        return {
          start: instantOf(day + opens * 60_000, zone),
          end: instantOf(day + (closes <= opens ? closes + 1440 : closes) * 60_000, zone),
        };
      })
      .sort((a, b) => a.start - b.start);
    for (const s of spans) {
      const before = out.at(-1);
      if (before && s.start <= before.end) before.end = Math.max(before.end, s.end);
      else if (s.end > s.start) out.push(s);
    }
  }
  return out.filter((o) => o.end > from && o.start <= to);
}

// The first of openings(), looked for a stretch at a time and no further than
// it is found, however far off "to" is. Hours that are known open some day once
// their exceptions, which are few, run out, so the search ends. One that goes
// on for weeks may be cut short at its end. Null: none. Undefined: not known.
export function firstOpening(
  site: Pick<Site, "hours" | "zone">,
  service: HoursService,
  from: number,
  to: number,
): Opening | null | undefined {
  let at = from;
  do {
    const list = openings(site, service, at, Math.min(at + LOOK_AHEAD, to));
    if (!list) return undefined;
    if (list[0]) return list[0];
    at += LOOK_AHEAD;
  } while (at < to);
  return null;
}

// The first opening in a list from openings() that ends after a moment.
export function openingAt(list: readonly Opening[], at: number): Opening | null {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((list[mid] as Opening).end > at) high = mid;
    else low = mid + 1;
  }
  return list[low] ?? null;
}

// When a truck that arrives at a moment can first be served. A set time
// (start and due the same) is the facility's word: whoever makes it is served
// then, whatever the usual hours. A window is worked while the facility is
// open, unless it is open at no time in what is left of the window, when the
// window is taken at its word too. Late, or with nothing booked, a truck waits
// for the next opening. Null: it never opens again.
export function servedFrom(
  next: (at: number) => Opening | null,
  booked: { start: number | null; due: number | null },
  arrive: number,
): number | null {
  const ready = Math.max(arrive, booked.start ?? arrive);
  const made = booked.due !== null && arrive <= booked.due;
  if (made && booked.due === booked.start) return ready;
  const open = next(ready);
  if (made && (!open || open.start > (booked.due as number))) return ready;
  return open && Math.max(ready, open.start);
}

// closed: what is booked lies wholly outside the facility's hours.
// appointment_required: it takes trucks by appointment only, and none is booked.
export const FACILITY_ISSUES = ["closed", "appointment_required"] as const;
export const FACILITY_ISSUES_ARE =
  "What is booked that the facility does not take, while the stop is not reached. closed: outside its hours. " +
  "appointment_required: it takes trucks by appointment only and none is booked. Never refused for either";
export type FacilityIssue = (typeof FACILITY_ISSUES)[number];

export type Booking = {
  service: HoursService;
  // Null for a stop of a trip's own.
  kind: "to_schedule" | "fcfs" | "appointment" | null;
  start: Date | null;
  // The end of a window; null for a set time.
  end: Date | null;
};

export function facilityIssues(site: Site, b: Booking): FacilityIssue[] {
  const out: FacilityIssue[] = [];
  if (b.start) {
    const start = b.start.getTime();
    // A set time at closing is taken: the last truck of the day.
    const open = b.end
      ? firstOpening(site, b.service, start, b.end.getTime())
      : firstOpening(site, b.service, start - 1, start);
    if (open === null) out.push("closed");
  }
  if (site.appointmentRequired && (b.kind === "to_schedule" || b.kind === "fcfs")) {
    out.push("appointment_required");
  }
  return out;
}

// When the facility opens for a truck whose ETA finds it closed. Null when it
// is served on arrival or when its booking begins, when the hours are not
// known, or when it opens on no day soon.
export function etaOpensAt(site: Site, b: Booking, eta: Date | null): number | null {
  if (!eta || !site.hours) return null;
  const start = b.start?.getTime() ?? null;
  const arrive = eta.getTime();
  const next = (at: number) => {
    const open = firstOpening(site, b.service, at, at + LOOK_AHEAD);
    return open === undefined ? { start: at, end: at } : open;
  };
  const from = servedFrom(next, { start, due: b.end?.getTime() ?? start }, arrive);
  return from !== null && from > Math.max(arrive, start ?? arrive) ? from : null;
}

// A moment as people say it: "Mon 2026-12-28 07:00".
export function dayAndTime(at: number, zone: string): string {
  const local = formatInZone(new Date(at), zone);
  const day = new Date(`${local.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", {
    weekday: "short",
    timeZone: "UTC",
  });
  return `${day} ${local.slice(0, 10)} ${local.slice(11, 16)}`;
}
