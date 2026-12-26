import { PAY_FREQUENCIES, type PayFrequency } from "../db/schema/index.js";
import { Problem } from "../http/problems.js";

// Pay periods (ST5). A schedule says how often a terminal pays; a period is
// a run of whole days in the terminal's time zone, given as YYYY-MM-DD.

export type PaySchedule = {
  frequency: PayFrequency;
  // A period's first day, for weekly and biweekly; ignored otherwise.
  anchor?: string | null | undefined;
  // Days after a period ends that its pay date falls.
  payDayOffsetDays: number;
};

export type PayPeriod = { start: string; end: string; payDate: string };

export const isPayFrequency = (v: unknown): v is PayFrequency =>
  typeof v === "string" && (PAY_FREQUENCIES as readonly string[]).includes(v);

const DAY_MS = 86_400_000;
const toMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const toDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (day: string, n: number) => toDay(toMs(day) + n * DAY_MS);
const lastOfMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const pad = (n: number) => String(n).padStart(2, "0");

// The period that holds this day.
export function periodOf(s: PaySchedule, day: string): PayPeriod {
  let start: string;
  let end: string;
  if (s.frequency === "weekly" || s.frequency === "biweekly") {
    const length = s.frequency === "weekly" ? 7 : 14;
    const anchor = s.anchor ?? "2026-01-04"; // a Sunday
    const offset = Math.floor((toMs(day) - toMs(anchor)) / DAY_MS);
    const k = Math.floor(offset / length);
    start = addDays(anchor, k * length);
    end = addDays(start, length - 1);
  } else {
    const y = Number(day.slice(0, 4));
    const m = Number(day.slice(5, 7));
    const d = Number(day.slice(8, 10));
    const last = lastOfMonth(y, m);
    if (s.frequency === "monthly") {
      start = `${y}-${pad(m)}-01`;
      end = `${y}-${pad(m)}-${pad(last)}`;
    } else if (d <= 15) {
      start = `${y}-${pad(m)}-01`;
      end = `${y}-${pad(m)}-15`;
    } else {
      start = `${y}-${pad(m)}-16`;
      end = `${y}-${pad(m)}-${pad(last)}`;
    }
  }
  return { start, end, payDate: addDays(end, s.payDayOffsetDays) };
}

// The latest period that has ended by this day (today's period's predecessor
// unless today is its last day).
export function lastEndedPeriod(s: PaySchedule, today: string): PayPeriod {
  const current = periodOf(s, today);
  return current.end === today ? current : periodOf(s, addDays(current.start, -1));
}

const badSchedule = (detail: string, path = "body") =>
  new Problem(400, "validation", "Bad Request", detail, { errors: [{ path, message: detail }] });

// Here and not in the store: terminals and pay plans check a schedule too, and
// must not load the statements, which load the trips.
export function checkSchedule(s: PaySchedule | null) {
  if (s === null) return;
  if (!isPayFrequency(s.frequency))
    throw badSchedule("frequency must be weekly, biweekly, semimonthly or monthly");
  if ((s.frequency === "weekly" || s.frequency === "biweekly") && !s.anchor)
    throw badSchedule(
      "A weekly or biweekly schedule needs an anchor: the first day of any one period",
      "anchor",
    );
}
