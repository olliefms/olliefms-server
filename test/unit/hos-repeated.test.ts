import { describe, expect, it } from "vitest";
import { repeatedRest } from "../../src/hos/repeated.js";
import { CYCLES, HOUR, MINUTE, midnights } from "../../src/hos/rules.js";
import { type HoursRow, statementOf } from "../../src/hos/store.js";

const T0 = Date.parse("2026-11-09T20:00:00-06:00");
const days = midnights(T0 - 8 * 24 * HOUR, 60, "America/Chicago");
const h = (n: number) => new Date(T0 + n * HOUR);
const row = (at: number, over: Partial<HoursRow> = {}) =>
  ({
    driverId: "d",
    asOf: h(at),
    status: "off_duty",
    driveMinutes: 120,
    windowMinutes: 60,
    cycleMinutes: 2000,
    breakMinutes: null,
    restingSince: null,
    recapMinutes: [],
    splitEndedAt: null,
    splitMinutes: null,
    splitSleeper: null,
    splitDrivenMinutes: null,
    splitCounted: null,
    ...over,
  }) as HoursRow;
const ask = (entry: HoursRow, ...earlier: HoursRow[]) =>
  repeatedRest(entry, earlier, statementOf, CYCLES["70_8"], days);

describe("a rest entered again", () => {
  const evening = row(0);
  // Three hours driven after a night's rest.
  const saved = row(14, { restingSince: h(0), driveMinutes: 480, windowMinutes: 660, cycleMinutes: 1820 });

  it("is looked into when its clocks are less than it would have left", () => {
    expect(ask(saved, evening)).toEqual({ driverId: "d", since: h(0), until: h(14), worked: false });
    // Typed to the minute.
    const typed = { ...saved, restingSince: new Date(T0 + 40_000) };
    expect(ask(typed, evening)).not.toBeNull();
  });

  it("is believed with the clocks of an unbroken rest", () => {
    expect(ask({ ...saved, driveMinutes: 660, windowMinutes: 840, cycleMinutes: 2000 }, evening)).toBeNull();
    // Off duty five hours: the window went on running.
    const early = row(5, { restingSince: h(0), windowMinutes: 0 });
    expect(ask(early, evening)).toBeNull();
    expect(ask({ ...early, driveMinutes: 60 }, evening)).not.toBeNull();
    // 34 hours would have given the whole cycle back.
    const later = row(35, { restingSince: h(0), driveMinutes: 660, windowMinutes: 840, cycleMinutes: 1700 });
    expect(ask(later, evening)).not.toBeNull();
    expect(ask({ ...later, cycleMinutes: 4200 }, evening)).toBeNull();
    // Back from eight days at home.
    const home = { ...later, asOf: h(8 * 24), cycleMinutes: 4200 };
    expect(ask(home, evening)).toBeNull();
  });

  it("is looked into when a clock was put up too, short of a restart it would soon claim", () => {
    const up = row(23.5, { restingSince: h(0), driveMinutes: 660, windowMinutes: 840, cycleMinutes: 2060 });
    expect(ask(up, evening)).not.toBeNull();
    expect(ask({ ...up, cycleMinutes: 2000 }, evening)).toBeNull();
  });

  it("goes back to the first entry of it, and sees one on duty in between", () => {
    const again = row(15, { ...saved, asOf: h(15), driveMinutes: 470 });
    expect(ask(again, saved, evening)).toMatchObject({ since: h(0), worked: false });
    expect(ask(again, row(12, { status: "driving" }), evening)).toMatchObject({ worked: true });
  });

  it("is a person's own to say when nothing earlier had it", () => {
    expect(ask(saved)).toBeNull();
    expect(ask({ ...saved, restingSince: h(3) }, evening)).toBeNull();
    expect(ask({ ...saved, restingSince: null }, evening)).toBeNull();
    expect(ask({ ...saved, status: "on_duty" }, evening)).toBeNull();
    expect(ask(saved, row(0, { status: "driving" }))).toBeNull();
    expect(ask({ ...saved, asOf: new Date(T0 + 14 * HOUR + MINUTE) }, evening)).not.toBeNull();
  });
});
