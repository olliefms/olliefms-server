import { describe, expect, it } from "vitest";
import type { FacilityHours, Weekday } from "../../src/db/schema/index.js";
import {
  type Booking,
  dayAndTime,
  etaOpensAt,
  facilityIssues,
  firstOpening,
  openings,
  type Site,
  servedFrom,
} from "../../src/facilities/hours.js";

const ZONE = "America/Chicago";
const WEEK: Weekday[] = ["mon", "tue", "wed", "thu", "fri"];
const site = (hours: Partial<FacilityHours>, over: Partial<Site> = {}): Site => ({
  hours: { weekly: [], exceptions: [], ...hours },
  appointmentRequired: null,
  zone: ZONE,
  ...over,
});
const DAYS = site({ weekly: [{ days: WEEK, opens: "07:00", closes: "15:30" }] });
const ms = (s: string) => Date.parse(s);
const shown = (s: Site, from: string, to: string, service: "pickup" | "delivery" | null = null) =>
  openings(s, service, ms(from), ms(to))?.map((o) =>
    [o.start, o.end].map((x) => dayAndTime(x, s.zone).slice(0, 20)).join(" to "),
  );
const booking = (over: Partial<Booking> = {}): Booking => ({
  service: "delivery",
  kind: "appointment",
  start: null,
  end: null,
  ...over,
});

describe("openings", () => {
  it("lists the week's windows in local time, and none on a day not listed", () => {
    // Friday noon to Monday noon, winter time.
    expect(shown(DAYS, "2026-12-04T12:00:00-06:00", "2026-12-07T12:00:00-06:00")).toEqual([
      "Fri 2026-12-04 07:00 to Fri 2026-12-04 15:30",
      "Mon 2026-12-07 07:00 to Mon 2026-12-07 15:30",
    ]);
  });

  it("runs a night window into the next day, and joins windows that touch", () => {
    const night = site({ weekly: [{ days: ["fri"], opens: "22:00", closes: "06:00" }] });
    expect(shown(night, "2026-12-05T03:00:00-06:00", "2026-12-05T04:00:00-06:00")).toEqual([
      "Fri 2026-12-04 22:00 to Sat 2026-12-05 06:00",
    ]);
    const always = site({
      weekly: [{ days: [...WEEK, "sat", "sun"], opens: "00:00", closes: "24:00" }],
    });
    expect(openings(always, null, ms("2026-12-04T12:00:00Z"), ms("2026-12-09T12:00:00Z"))).toHaveLength(1);
  });

  it("puts an exception in place of the day it names", () => {
    const holiday = site({
      weekly: DAYS.hours?.weekly ?? [],
      exceptions: [
        { date: "2026-12-24", windows: [{ opens: "07:00", closes: "11:00" }] },
        { date: "2026-12-25", windows: [], note: "Christmas" },
      ],
    });
    expect(shown(holiday, "2026-12-24T00:00:00-06:00", "2026-12-28T08:00:00-06:00")).toEqual([
      "Thu 2026-12-24 07:00 to Thu 2026-12-24 11:00",
      "Mon 2026-12-28 07:00 to Mon 2026-12-28 15:30",
    ]);
  });

  it("keeps shipping and receiving apart, and says nothing of one never given", () => {
    const split = site({
      weekly: [
        { days: ["mon"], opens: "06:00", closes: "10:00", for: "delivery" },
        { days: ["mon"], opens: "12:00", closes: "18:00", for: "pickup" },
      ],
    });
    const day = ["2026-12-07T00:00:00-06:00", "2026-12-07T23:00:00-06:00"] as const;
    expect(shown(split, ...day, "delivery")).toEqual(["Mon 2026-12-07 06:00 to Mon 2026-12-07 10:00"]);
    expect(shown(split, ...day, "pickup")).toEqual(["Mon 2026-12-07 12:00 to Mon 2026-12-07 18:00"]);
    expect(shown(split, ...day)).toHaveLength(2);
    const shipsOnly = site({ weekly: [{ days: ["mon"], opens: "06:00", closes: "10:00", for: "pickup" }] });
    expect(openings(shipsOnly, "delivery", 0, 1)).toBeNull();
  });

  it("follows the clocks when they change", () => {
    const all = site({ weekly: [{ days: [...WEEK, "sat", "sun"], opens: "02:30", closes: "04:00" }] });
    // 2027-03-14: 02:30 does not exist; it opens at 03:30 daylight time.
    const [spring] = openings(all, null, ms("2027-03-14T07:00:00Z"), ms("2027-03-14T12:00:00Z")) ?? [];
    expect(spring).toEqual({ start: ms("2027-03-14T03:30:00-05:00"), end: ms("2027-03-14T04:00:00-05:00") });
    const early = site({ weekly: [{ days: ["sun"], opens: "01:30", closes: "04:00" }] });
    // 2026-11-01: 01:30 comes twice; the first counts.
    const [fall] = openings(early, null, ms("2026-11-01T05:00:00Z"), ms("2026-11-01T12:00:00Z")) ?? [];
    expect(fall).toEqual({ start: ms("2026-11-01T01:30:00-05:00"), end: ms("2026-11-01T04:00:00-06:00") });
  });
});

describe("servedFrom", () => {
  // Open 100 to 200 and 300 to 400.
  const next = (at: number) =>
    [
      { start: 100, end: 200 },
      { start: 300, end: 400 },
    ].find((o) => o.end > at) ?? null;
  it.each([
    ["a set time made, though closed then", { start: 250, due: 250 }, 240, 250],
    ["a set time missed after closing", { start: 190, due: 190 }, 210, 300],
    ["a set time missed while open", { start: 110, due: 110 }, 150, 150],
    ["inside a window, open", { start: 100, due: 400 }, 150, 150],
    ["inside a window, closed for now", { start: 100, due: 400 }, 220, 300],
    ["inside a window with no opening left in it", { start: 100, due: 250 }, 220, 220],
    ["before the window", { start: 150, due: 400 }, 10, 150],
    ["nothing booked, before opening", { start: null, due: null }, 10, 100],
  ])("%s", (_what, booked, arrive, served) => {
    expect(servedFrom(next, booked, arrive)).toBe(served);
  });
  it("never, once it opens no more", () => {
    expect(servedFrom(next, { start: null, due: null }, 400)).toBeNull();
  });
});

describe("issues and ETAs", () => {
  const at = (s: string) => new Date(ms(s));
  it("finds a booking wholly outside the hours, and one missing where it is needed", () => {
    const sunday = booking({ start: at("2026-12-06T14:00:00-06:00") });
    expect(facilityIssues(DAYS, sunday)).toEqual(["closed"]);
    // A window that takes in any opening is fine.
    expect(facilityIssues(DAYS, { ...sunday, end: at("2026-12-07T08:00:00-06:00") })).toEqual([]);
    expect(facilityIssues(DAYS, booking({ start: at("2026-12-07T15:31:00-06:00") }))).toEqual(["closed"]);
    const strict = { ...DAYS, appointmentRequired: true };
    expect(facilityIssues(strict, booking({ kind: "to_schedule" }))).toEqual(["appointment_required"]);
    expect(facilityIssues(strict, booking({ start: at("2026-12-07T08:00:00-06:00") }))).toEqual([]);
    expect(facilityIssues(site({}, { hours: null }), sunday)).toEqual([]);
  });

  it("says when it opens for an ETA that finds it closed", () => {
    const friday = booking({
      kind: "fcfs",
      start: at("2026-12-04T07:00:00-06:00"),
      end: at("2026-12-04T15:30:00-06:00"),
    });
    const monday = ms("2026-12-07T07:00:00-06:00");
    expect(etaOpensAt(DAYS, friday, at("2026-12-04T15:40:00-06:00"))).toBe(monday);
    expect(etaOpensAt(DAYS, friday, at("2026-12-04T15:00:00-06:00"))).toBeNull();
    // Early for the window is not closed.
    expect(etaOpensAt(DAYS, friday, at("2026-12-04T05:00:00-06:00"))).toBeNull();
    expect(etaOpensAt(DAYS, booking(), at("2026-12-05T05:00:00-06:00"))).toBe(monday);
    expect(etaOpensAt(site({}, { hours: null }), booking(), at("2026-12-05T05:00:00-06:00"))).toBeNull();
  });
});

describe("dates far apart", () => {
  it("finds the first opening past a long closure without working out every day", () => {
    const shut = site({
      weekly: [{ days: ["mon"], opens: "07:00", closes: "15:00" }],
      exceptions: Array.from({ length: 100 }, (_, i) => ({
        date: new Date(ms("2027-01-04T00:00:00Z") + i * 7 * 86_400_000).toISOString().slice(0, 10),
        windows: [],
      })),
    });
    const started = performance.now();
    const open = firstOpening(shut, null, ms("2027-01-01T00:00:00Z"), ms("9999-01-01T00:00:00Z"));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(open && dayAndTime(open.start, ZONE)).toBe("Mon 2028-12-04 07:00");
    expect(firstOpening(shut, null, ms("2027-01-01T00:00:00Z"), ms("2028-01-01T00:00:00Z"))).toBeNull();
    expect(firstOpening(site({}), null, 0, 1)).toBeUndefined();
  });

  it("takes a set time at closing, but not a truck there after it", () => {
    const at = (s: string) => facilityIssues(DAYS, booking({ start: new Date(s) }));
    expect(at("2026-12-04T15:30:00-06:00")).toEqual([]);
    expect(at("2026-12-04T15:31:00-06:00")).toEqual(["closed"]);
  });
});
