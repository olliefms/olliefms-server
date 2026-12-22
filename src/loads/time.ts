// Appointment times. Stored as instants; given and shown as local times in the
// stop's IANA time zone. A time given with an offset (Z or ±hh:mm) is that
// instant; one given without is a wall-clock time in the stop's zone, refused
// when that zone skips it or has it twice (a daylight-saving change), where
// only an offset says which is meant.

const WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/i;
const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

export const APPOINTMENT_FORMAT =
  "a date and time such as 2026-12-04T15:00 (in the stop's time zone) or 2026-12-04T15:00:00-06:00";

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

// The wall-clock fields at an instant in a zone, as if they were UTC.
export function wallClockMs(ms: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const p of formatterFor(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return Date.UTC(
    parts.year ?? 0,
    (parts.month ?? 1) - 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
  );
}

// The zone's offset from UTC at an instant, in milliseconds (whole seconds).
function offsetAt(ms: number, timeZone: string): number {
  const whole = Math.floor(ms / 1000) * 1000;
  return wallClockMs(whole, timeZone) - whole;
}

// The instant a zone's clocks show a wall-clock time (its fields as if they
// were UTC). Where they show it twice, the first; where they skip it, as long
// after the skip as the time was into it. For hours that repeat every week,
// where parseAppointment's refusal would help no one.
export function instantOf(wall: number, timeZone: string): number {
  const before = wall - offsetAt(wall - 86_400_000, timeZone);
  const after = wall - offsetAt(wall + 86_400_000, timeZone);
  if (before === after) return before;
  const fits = [before, after].filter((ms) => wallClockMs(ms, timeZone) === wall);
  return fits.length ? Math.min(...fits) : before;
}

export type ParsedTime = { ok: true; at: Date } | { ok: false; reason: string };

export function parseAppointment(given: string, timeZone: string): ParsedTime {
  if (WITH_OFFSET.test(given)) {
    const ms = Date.parse(given);
    return Number.isNaN(ms)
      ? { ok: false, reason: `must be ${APPOINTMENT_FORMAT}` }
      : { ok: true, at: new Date(ms) };
  }
  const m = WALL_CLOCK.exec(given);
  if (!m) return { ok: false, reason: `must be ${APPOINTMENT_FORMAT}` };
  const [year, month, day, hour, minute, second] = m.slice(1).map((v) => Number(v ?? 0)) as number[];
  const wall = Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1, hour ?? 0, minute ?? 0, second ?? 0);
  // Not a real date (2026-02-30), or out of range.
  const check = new Date(wall);
  if (
    Number.isNaN(wall) ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    (hour ?? 0) > 23 ||
    (minute ?? 0) > 59 ||
    (second ?? 0) > 59
  ) {
    return { ok: false, reason: `must be ${APPOINTMENT_FORMAT}` };
  }
  // The zone's offsets either side of the time; each gives a candidate
  // instant, kept only if it shows the time asked for.
  const day1 = 86_400_000;
  const candidates = new Set([
    wall - offsetAt(wall - day1, timeZone),
    wall - offsetAt(wall + day1, timeZone),
  ]);
  const fits = [...candidates].filter((ms) => wallClockMs(ms, timeZone) === wall).sort((a, b) => a - b);
  if (fits.length === 0) {
    return { ok: false, reason: `${given} does not exist in ${timeZone} (the clocks skip it)` };
  }
  if (fits.length > 1) {
    return {
      ok: false,
      reason: `${given} happens twice in ${timeZone} (the clocks go back); give it with an offset`,
    };
  }
  return { ok: true, at: new Date(fits[0] as number) };
}

const pad = (n: number, width = 2) => String(Math.abs(n)).padStart(width, "0");

// The instant as a local time in the zone, with its offset:
// 2026-12-04T15:00:00-06:00.
export function formatInZone(at: Date, timeZone: string): string {
  const ms = at.getTime();
  const offset = offsetAt(ms, timeZone);
  const wall = new Date(Math.floor(ms / 1000) * 1000 + offset);
  const minutes = Math.round(offset / 60_000);
  const sign = minutes < 0 ? "-" : "+";
  return (
    `${wall.getUTCFullYear()}-${pad(wall.getUTCMonth() + 1)}-${pad(wall.getUTCDate())}` +
    `T${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())}:${pad(wall.getUTCSeconds())}` +
    `${sign}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`
  );
}

// The instant as a wall-clock time in the zone, without an offset
// (2026-12-04T15:00:00), the form parseAppointment reads in a zone.
export const wallClockIn = (at: Date, timeZone: string): string => formatInZone(at, timeZone).slice(0, 19);
