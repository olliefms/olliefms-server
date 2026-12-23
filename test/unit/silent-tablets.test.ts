import { describe, expect, it } from "vitest";
import { quietSince, type Tablet } from "../../src/attention/tablets.js";
import { NOTIFICATION_TYPES } from "../../src/notifications/catalog.js";

const NOW = new Date("2026-12-23T18:00:00Z");
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3600_000);
const tablet = (seenHoursAgo: number | null, onPower: boolean | null): Tablet => ({
  id: "d",
  name: "Cab tablet",
  truckId: "t",
  unitNumber: "101",
  pairedAt: ago(1000),
  seenAt: seenHoursAgo === null ? null : ago(seenHoursAgo),
  onPower,
  batteryPercent: null,
  unsent: null,
});
const since = (t: Tablet, workFrom: Date | null, minutes = 240) => quietSince(t, workFrom, minutes, NOW);

describe("when a tablet has been quiet too long", () => {
  it("waits as long as for a trip while it had power at work, and an hour at the least", () => {
    expect(since(tablet(3.9, true), ago(20))).toBeNull();
    expect(since(tablet(5, true), ago(20))).toEqual(ago(1));
    expect(since(tablet(0.9, true), ago(20), 15)).toBeNull();
    expect(since(tablet(1.1, true), ago(20), 15)).not.toBeNull();
  });
  it("gives one on its battery, or that never said, twelve hours", () => {
    for (const power of [false, null]) {
      expect(since(tablet(11, power), ago(20))).toBeNull();
      expect(since(tablet(13, power), ago(20))).toEqual(ago(1));
    }
    expect(since(tablet(13, false), ago(20), 1440)).toBeNull();
    expect(since(tablet(null, null), ago(13))).toEqual(ago(1));
  });
  it("counts from when the work began, not through the days parked before it", () => {
    expect(since(tablet(100, true), ago(1))).toBeNull();
    expect(since(tablet(100, true), ago(5))).toEqual(ago(1));
  });
  it("leaves a truck with no work alone, unless its tablet had power three days ago", () => {
    expect(since(tablet(71, true), null)).toBeNull();
    expect(since(tablet(73, true), null)).toEqual(ago(1));
    expect(since(tablet(900, false), null)).toBeNull();
    expect(since(tablet(900, null), null)).toBeNull();
  });
});

describe("what the office is told", () => {
  const { title, body, path } = NOTIFICATION_TYPES["tablet.silent"];
  const data = {
    truckId: "t1",
    truckNumber: "101",
    tripNumber: "T-7",
    driverName: "Dana",
    seenAt: "2026-12-23T08:10:00-06:00",
    onPower: true,
    batteryPercent: 80,
    tripSilent: false,
  };
  it("says what was last known", () => {
    expect(title(data)).toBe("No word from truck 101's tablet");
    expect(body(data)).toBe(
      "Last heard Wed, Dec 23, 8:10 AM, on power, battery 80%. On trip T-7. Ask Dana to check that it has power and Cab is open",
    );
    expect(body({ ...data, tripSilent: true })).toContain("Nothing else heard from trip T-7 either.");
    expect(path({ kind: "device", id: "d" }, data)).toBe("/trucks/t1");
  });
  it("manages with nothing known", () => {
    expect(body({ ...data, seenAt: null, onPower: null, batteryPercent: null, driverName: null })).toBe(
      "Not heard since it was paired. On trip T-7. Ask the driver to check that it has power and Cab is open",
    );
  });
});
