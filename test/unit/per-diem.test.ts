import { describe, expect, it } from "vitest";
import { irsRate, perDay, perMile } from "../../src/perDiem/amounts.js";
import { type Asked, awayDays, type Seen } from "../../src/perDiem/days.js";
import { gaps, taxFigures } from "../../src/perDiem/pdf.js";
import { resolve } from "../../src/perDiem/terms.js";

// Per diem: the days a driver was away, and what they come to
// (docs/design/per-diem.md). December 2026 in Chicago; the 7th is a Monday.

const HOUR = 3_600_000;
const HOME = { lat: 32.78, lng: -96.8 };
const at = (day: number, hour: number) => Date.parse("2026-12-01T06:00:00Z") + ((day - 1) * 24 + hour) * HOUR;
const MEMPHIS = { lat: 35.15, lng: -90.05 };
const ATLANTA = { lat: 33.75, lng: -84.39 };
const NEAR_HOME = { lat: 32.9, lng: -96.9 };

// In one place from one hour to another, heard every 30 minutes.
const stay = (p: { lat: number; lng: number }, from: number, to: number): Seen[] => {
  const out: Seen[] = [];
  for (let t = from; t <= to; t += HOUR / 2) out.push({ ...p, at: t });
  return out;
};
// Driving from one place to another.
const drive = (
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
  from: number,
  to: number,
) => {
  const out: Seen[] = [];
  for (let t = from; t <= to; t += HOUR / 2) {
    const f = (t - from) / (to - from);
    out.push({ at: t, lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f });
  }
  return out;
};
const ask = (seen: Seen[], extra: Partial<Asked> = {}) =>
  awayDays({
    seen,
    homes: [HOME],
    homeMiles: 25,
    trips: [{ id: "t1", began: at(7, 5), to: at(11, 14) }],
    zone: "America/Chicago",
    since: at(4, 0),
    now: at(20, 0),
    ...extra,
  });
const said = (days: ReturnType<typeof ask>) =>
  days.map((d) => `${d.day.slice(8)} ${d.found}${d.unclear ? " ?" : ""}`);

const WEEK = [
  ...stay(HOME, at(4, 0), at(7, 6)),
  ...drive(HOME, MEMPHIS, at(7, 6.5), at(7, 15)),
  ...stay(MEMPHIS, at(7, 15.5), at(8, 6)),
  ...drive(MEMPHIS, ATLANTA, at(8, 6.5), at(8, 14)),
  ...stay(ATLANTA, at(8, 14.5), at(10, 6)),
  ...drive(ATLANTA, MEMPHIS, at(10, 6.5), at(10, 14)),
  ...stay(MEMPHIS, at(10, 14.5), at(11, 5)),
  ...drive(MEMPHIS, HOME, at(11, 5.5), at(11, 14)),
  ...stay(HOME, at(11, 14.5), at(19, 23)),
];

describe("the tax figures of a year's days", () => {
  const on = (day: string, classification: string | null, settledMethod: string | null) => ({
    day,
    kind: "full" as const,
    jurisdiction: "TN",
    classification,
    settledMethod,
  });
  it("are for a contractor's days alone, and never for one paid tax-free", () => {
    const days = [
      on("2026-12-01", "company", "per_day"),
      on("2026-12-02", "company", "none"),
      on("2026-12-03", "owner_operator", null),
      on("2026-12-04", null, null),
    ];
    const now = taxFigures(days, "owner_operator");
    expect(now.irs.limit).toBe(16_000);
    expect(days.map(now.without)).toEqual(["Paid", "Employee", null, null]);
    // Made an employee since: the contractor's day keeps its amount.
    expect(taxFigures(days, "company")).toMatchObject({ contractor: true, irs: { limit: 8000 } });
    expect(taxFigures(days.slice(0, 2), "company")).toMatchObject({ contractor: false, irs: { limit: 0 } });
  });
});

describe("the days of a year not counted", () => {
  const now = new Date("2026-12-28T18:00:00Z");
  it("are those before, between and after what was", () => {
    expect(gaps(2026, [{ from: "2026-01-01", to: "2026-12-27" }], now)).toEqual([]);
    expect(gaps(2026, [{ from: "2026-11-20", to: "2026-12-27" }], now)).toEqual([
      { from: "2026-01-01", to: "2026-11-19" },
    ]);
    expect(
      gaps(
        2025,
        [
          { from: "2025-01-01", to: "2025-03-31" },
          { from: "2025-06-01", to: "2025-09-30" },
        ],
        now,
      ),
    ).toEqual([
      { from: "2025-04-01", to: "2025-05-31" },
      { from: "2025-10-01", to: "2025-12-31" },
    ]);
    expect(gaps(2025, [], now)).toEqual([{ from: "2025-01-01", to: "2025-12-31" }]);
    expect(gaps(2027, [], now)).toEqual([]);
  });
});

describe("days away", () => {
  it("counts Monday to Friday, with the day out and the day home apart", () => {
    const days = ask(WEEK);
    expect(said(days)).toEqual(["07 leaving", "08 full", "09 full", "10 full", "11 returning"]);
    expect(days.every((d) => d.tripId === "t1")).toBe(true);
    expect(days[1]?.place).toEqual(ATLANTA);
  });

  it("leaves out a long day that ends at home, and a night drive with no rest", () => {
    expect(
      ask([
        ...stay(HOME, at(4, 0), at(7, 5)),
        ...drive(HOME, MEMPHIS, at(7, 5.5), at(7, 13)),
        ...drive(MEMPHIS, HOME, at(7, 13.5), at(7, 21)),
        ...stay(HOME, at(7, 21.5), at(19, 0)),
      ]),
    ).toEqual([]);
    expect(
      ask([
        ...stay(HOME, at(4, 0), at(7, 18)),
        ...drive(HOME, MEMPHIS, at(7, 18.5), at(8, 2)),
        ...drive(MEMPHIS, HOME, at(8, 2.5), at(8, 10)),
        ...stay(HOME, at(8, 10.5), at(19, 0)),
      ]),
    ).toEqual([]);
  });

  it("does not end a time away by passing through home", () => {
    const seen = [
      ...stay(HOME, at(4, 0), at(7, 6)),
      ...drive(HOME, MEMPHIS, at(7, 6.5), at(7, 15)),
      ...stay(MEMPHIS, at(7, 15.5), at(8, 6)),
      ...drive(MEMPHIS, HOME, at(8, 6.5), at(8, 15)),
      ...stay(HOME, at(8, 15.5), at(8, 18)),
      ...drive(HOME, MEMPHIS, at(8, 18.5), at(9, 3)),
      ...stay(MEMPHIS, at(9, 3.5), at(9, 12)),
      ...drive(MEMPHIS, HOME, at(9, 12.5), at(9, 21)),
      ...stay(HOME, at(9, 21.5), at(19, 0)),
    ];
    expect(said(ask(seen))).toEqual(["07 leaving", "08 full", "09 returning"]);
  });

  it("takes near home for home, and a driver's own place as well as the terminal", () => {
    const seen = [...stay(HOME, at(4, 0), at(7, 6)), ...stay(NEAR_HOME, at(7, 7), at(12, 0))];
    expect(ask(seen)).toEqual([]);
    expect(ask(WEEK, { homes: [HOME, MEMPHIS] }).map((d) => d.found)).toEqual([
      "leaving",
      "full",
      "returning",
    ]);
    expect(ask(WEEK, { homes: [] })).toEqual([]);
  });

  it("counts only times away with a trip in them", () => {
    expect(ask(WEEK, { trips: [] })).toEqual([]);
  });

  it("is sure of a night with the tablet off when the truck wakes where it slept", () => {
    const quiet = WEEK.filter((s) => s.at < at(8, 15) || s.at > at(10, 5));
    expect(said(ask(quiet))).toEqual(["07 leaving", "08 full", "09 full", "10 full", "11 returning"]);
  });

  it("asks somebody to look where the truck was not heard from", () => {
    const lost = WEEK.filter((s) => s.at < at(8, 8) || s.at > at(10, 10));
    expect(said(ask(lost))).toEqual(["07 leaving", "08 full", "09 full ?", "10 full", "11 returning"]);
  });

  it("asks about days known only from the stops of a trip", () => {
    const stops: Seen[] = [
      { ...HOME, at: at(7, 6), stop: true },
      { ...MEMPHIS, at: at(7, 15), stop: true },
      { ...ATLANTA, at: at(9, 9), stop: true },
      { ...HOME, at: at(11, 14), stop: true },
    ];
    const days = ask(stops);
    expect(days.map((d) => d.found)).toEqual(["leaving", "full", "full", "full", "returning"]);
    expect(days.every((d) => d.unclear)).toBe(true);
  });

  it("asks about whole days parked between trips", () => {
    const seen = [
      ...stay(HOME, at(4, 0), at(7, 6)),
      ...drive(HOME, MEMPHIS, at(7, 6.5), at(7, 15)),
      ...stay(MEMPHIS, at(7, 15.5), at(14, 6)),
      ...drive(MEMPHIS, HOME, at(14, 6.5), at(14, 15)),
      ...stay(HOME, at(14, 15.5), at(19, 0)),
    ];
    const trips = [{ id: "t1", began: at(7, 5), to: at(7, 16) }];
    expect(said(ask(seen, { trips })).slice(0, 3)).toEqual(["07 leaving", "08 full ?", "09 full ?"]);
  });

  it("says nothing of today, and counts a driver still out as far as is known", () => {
    const now = at(9, 12);
    const days = ask(
      WEEK.filter((s) => s.at <= now),
      { now },
    );
    expect(said(days)).toEqual(["07 leaving", "08 full"]);
  });

  it("asks about every day a silence on the way home may have been the last", () => {
    // Heard on the road on Thursday the 10th, and next at home on Sunday.
    const seen = [...WEEK.filter((s) => s.at < at(10, 8)), ...stay(HOME, at(13, 7), at(19, 0))];
    const days = said(ask(seen, { trips: [{ id: "t1", began: at(7, 5), to: at(10, 10) }] }));
    expect(days).toEqual([
      "07 leaving",
      "08 full",
      "09 full",
      "10 full ?",
      "11 full ?",
      "12 full ?",
      "13 returning ?",
    ]);
  });

  it("asks about a driver first heard from far out after a silence, not after a night at home", () => {
    const late = WEEK.filter((s) => s.at < at(6, 12) || s.at > at(8, 7));
    expect(said(ask(late)).slice(0, 2)).toEqual(["07 leaving ?", "08 full"]);
    const night = WEEK.filter((s) => s.at < at(6, 18) || s.at > at(7, 6.9));
    expect(said(ask(night))[0]).toBe("07 leaving");
  });

  it("does not call the last day known a full one when the driver may be home", () => {
    const seen = WEEK.filter((s) => s.at < at(11, 8));
    const trips = [{ id: "t1", began: at(7, 5), to: at(11, 6) }];
    expect(said(ask(seen, { trips, now: at(12, 8) })).at(-1)).toBe("11 full ?");
    // Still on a trip, the driver is out.
    const running = [{ id: "t1", began: at(7, 5), to: at(12, 8) }];
    expect(said(ask(seen, { trips: running, now: at(12, 8) })).at(-1)).toBe("11 full");
  });

  it("knows nothing of a day by a trip that has not begun", () => {
    const trips = [
      { id: "t1", began: at(7, 5), to: at(8, 14) },
      { id: "t2", began: null, to: at(20, 0) },
    ];
    const days = ask(WEEK, { trips });
    expect(said(days)).toEqual(["07 leaving", "08 full", "09 full ?", "10 full", "11 returning"]);
  });

  it("asks where it isn't sure the truck was theirs", () => {
    const doubts = [{ from: at(8, 3), to: at(8, 20) }];
    expect(said(ask(WEEK, { doubts }))[1]).toBe("08 full ?");
  });

  it("does not take a truck last heard from on its way home for one out all night", () => {
    const seen = WEEK.filter((s) => s.at < at(7, 12));
    expect(ask(seen, { now: at(9, 0), trips: [{ id: "t", began: at(7, 5), to: at(7, 12) }] })).toEqual([]);
  });

  it("knows a time away that began before it reads", () => {
    const since = at(8, 0);
    const days = ask(
      WEEK.filter((s) => s.at >= since),
      { since },
    );
    expect(said(days)).toEqual(["08 full", "09 full", "10 full", "11 returning"]);
  });

  it("keeps to local days when the clocks change", () => {
    // Clocks go back on 1 November 2026.
    const t0 = Date.parse("2026-10-30T05:00:00Z");
    const h = (n: number) => t0 + n * HOUR;
    const days = awayDays({
      seen: [
        ...stay(HOME, h(0), h(8)),
        ...drive(HOME, MEMPHIS, h(8.5), h(16)),
        ...stay(MEMPHIS, h(16.5), h(80)),
        ...drive(MEMPHIS, HOME, h(80.5), h(89)),
        ...stay(HOME, h(89.5), h(120)),
      ],
      homes: [HOME],
      homeMiles: 25,
      trips: [{ id: "t", began: h(8), to: h(89) }],
      zone: "America/Chicago",
      since: t0,
      now: h(200),
    });
    expect(days.map((d) => `${d.day} ${d.found}`)).toEqual([
      "2026-10-30 leaving",
      "2026-10-31 full",
      "2026-11-01 full",
      "2026-11-02 returning",
    ]);
  });
});

const week = (["leaving", "full", "full", "full", "returning"] as const).map((kind, i) => ({
  day: `2026-12-${String(7 + i).padStart(2, "0")}`,
  kind,
  jurisdiction: "TN",
}));

describe("what per diem comes to", () => {
  it("per day: half for the day out and the day home", () => {
    const r = perDay(week, 8000, { leaving: 50, returning: 50 });
    expect([r.total, r.limit, r.taxFree, r.excess]).toEqual([32000, 32000, 32000, 0]);
  });
  it("per day: what is over the IRS rate is pay", () => {
    const r = perDay(week, 10000, { leaving: 75, returning: 75 });
    expect([r.total, r.taxFree, r.excess]).toEqual([45000, 36000, 9000]);
  });
  it("per mile: against the days it took", () => {
    expect(perMile(week, 2500, 0.1)).toMatchObject({ total: 25000, limit: 36000, excess: 0 });
    expect(perMile(week, 2500, 0.16)).toMatchObject({ total: 40000, taxFree: 36000, excess: 4000 });
    expect(perMile([], 100, 0.1)).toMatchObject({ limit: 0, taxFree: 0, excess: 1000 });
  });
  it("has the higher rate outside the lower 48, and goes on with the last known", () => {
    expect(irsRate("2026-12-07", "TX")).toBe(8000);
    expect(irsRate("2026-12-07", "ON")).toBe(8600);
    expect(irsRate("2026-12-07", "AK")).toBe(8600);
    expect(irsRate("2026-12-07", null)).toBe(8000);
    expect(irsRate("2031-01-01", "TX")).toBe(8000);
  });
});

describe("the terms that apply", () => {
  const none = {
    method: null,
    dailyAmount: null,
    amountPerMile: null,
    leavingShare: null,
    returningShare: null,
    startsOn: null,
    homeMiles: null,
    funding: null,
    wagePercent: null,
    driversChoose: null,
    joined: null,
    homeFacilityId: null,
  };
  it("takes each field from the nearest level that sets it", () => {
    const company = { ...none, method: "per_day" as const, dailyAmount: 80, returningShare: 0 };
    expect(resolve([{ ...none, dailyAmount: 60 }, { ...none, homeMiles: 40 }, company])).toMatchObject({
      method: "per_day",
      dailyAmount: 60,
      leavingShare: 75,
      returningShare: 0,
      homeMiles: 40,
    });
    expect(resolve([{ ...none, method: "none" }, company]).method).toBe("none");
  });
});
