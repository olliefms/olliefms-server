import { describe, expect, it } from "vitest";
import { type Before, carried } from "../../src/hos/carry.js";
import type { HoursInput } from "../../src/hos/store.js";

// What an entry that leaves out the recap or the split keeps of the one
// before it. Days are the home terminal's, here Chicago (UTC-6).

const ZONE = "America/Chicago";
const LIMIT = 4200 * 60_000;
const at = (iso: string) => new Date(iso);
const FIRST = at("2026-12-22T18:00:00Z"); // Noon on the 22nd.

const row = (over: Partial<Before> = {}): Before => ({
  asOf: FIRST,
  status: "on_duty",
  driveMinutes: 400,
  windowMinutes: 600,
  restingSince: null,
  recapMinutes: [300, 200, 100],
  splitEndedAt: null,
  splitMinutes: null,
  splitSleeper: null,
  splitDrivenMinutes: null,
  splitCounted: null,
  ...over,
});
const entry = (over: Partial<HoursInput> = {}): HoursInput => ({
  status: "on_duty",
  driveMinutes: 300,
  windowMinutes: 480,
  cycleMinutes: 2000,
  ...over,
});
const keep = (before: Before[], input: HoursInput, asOf: Date) => carried(before, input, asOf, ZONE, LIMIT);

describe("the recap", () => {
  const recap = (before: Before[], input: HoursInput, asOf: string) =>
    keep(before, input, at(asOf)).recapMinutes;

  it("is kept, less the home terminal's midnights since", () => {
    expect(recap([row()], entry(), "2026-12-22T20:00:00Z")).toEqual([300, 200, 100]);
    // Midnight in Chicago is 06:00Z, not 00:00Z.
    expect(recap([row()], entry(), "2026-12-23T05:59:00Z")).toEqual([300, 200, 100]);
    expect(recap([row()], entry(), "2026-12-23T06:00:00Z")).toEqual([200, 100]);
  });

  it("is what the entry says when it says something, none included", () => {
    expect(recap([row()], entry({ recapMinutes: [] }), "2026-12-22T20:00:00Z")).toEqual([]);
    expect(recap([row()], entry({ recapMinutes: [60] }), "2026-12-22T20:00:00Z")).toEqual([60]);
    expect(recap([], entry(), "2026-12-22T20:00:00Z")).toBeUndefined();
  });

  it("is dropped once a 34-hour restart may have come between", () => {
    expect(recap([row()], entry(), "2026-12-24T03:59:00Z")).toEqual([200, 100]);
    expect(recap([row()], entry(), "2026-12-24T04:00:00Z")).toBeUndefined();
    // Rests told piece by piece are counted from the last time on duty.
    const rested = (asOf: string, restingSince: Date | null = null) =>
      row({ asOf: at(asOf), status: "off_duty", restingSince });
    const later = "2026-12-24T04:00:00Z";
    expect(recap([rested("2026-12-23T18:00:00Z"), row()], entry(), later)).toBeUndefined();
    expect(recap([rested("2026-12-23T18:00:00Z", FIRST)], entry(), later)).toBeUndefined();
    // Nothing says when the driver was last on duty.
    expect(recap([rested("2026-12-23T18:00:00Z")], entry(), later)).toBeUndefined();
    const long = entry({ status: "off_duty", restingSince: at("2026-12-22T10:00:00Z") });
    expect(recap([row()], long, "2026-12-23T20:00:00Z")).toBeUndefined();
  });

  it("is dropped when more would come back than was used", () => {
    expect(recap([row()], entry({ cycleMinutes: 3600 }), "2026-12-22T20:00:00Z")).toEqual([300, 200, 100]);
    expect(recap([row()], entry({ cycleMinutes: 3601 }), "2026-12-22T20:00:00Z")).toBeUndefined();
  });
});

describe("the split", () => {
  const first = row({
    splitEndedAt: at("2026-12-22T17:00:00Z"),
    splitMinutes: 180,
    splitSleeper: false,
    splitDrivenMinutes: 50,
    splitCounted: true,
  });
  const split = (input: HoursInput, asOf: string, before = first) => keep([before], input, at(asOf)).split;

  it("is kept through driving, with the driving since added", () => {
    // Four hours later, three of them driving.
    expect(split(entry({ driveMinutes: 220, windowMinutes: 360 }), "2026-12-22T22:00:00Z")).toEqual({
      endedAt: first.splitEndedAt,
      minutes: 180,
      sleeper: false,
      drivenMinutes: 230,
      countedInWindow: true,
    });
  });

  it("is dropped once another rest of 2 hours can have been taken", () => {
    expect(split(entry({ driveMinutes: 400 }), "2026-12-22T19:59:00Z")).not.toBeNull();
    expect(split(entry({ driveMinutes: 400 }), "2026-12-22T20:00:00Z")).toBeNull();
    // More driving time left than before: a rest gave it back.
    expect(split(entry({ driveMinutes: 500 }), "2026-12-22T18:30:00Z")).toBeNull();
  });

  it("is kept through the rest under way, and dropped when that one ends", () => {
    const resting = { ...first, status: "sleeper", restingSince: FIRST } as Before;
    const still = entry({ status: "sleeper", restingSince: FIRST, driveMinutes: 400 });
    expect(split(still, "2026-12-22T23:00:00Z", resting)).not.toBeNull();
    expect(split(entry({ driveMinutes: 400 }), "2026-12-22T23:00:00Z", resting)).toBeNull();
  });

  it("is what the entry says when it says something, none included", () => {
    expect(split(entry({ split: null }), "2026-12-22T18:30:00Z")).toBeNull();
  });

  it("gives nothing back twice when the window already leaves the rest out", () => {
    const kept = split(entry({ driveMinutes: 400, windowMinutes: 700 }), "2026-12-22T18:30:00Z");
    expect(kept?.countedInWindow).toBe(false);
  });
});
