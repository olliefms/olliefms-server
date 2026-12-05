import { describe, expect, it } from "vitest";
import { formatInZone, parseAppointment } from "../../src/loads/time.js";

const at = (given: string, zone: string) => {
  const r = parseAppointment(given, zone);
  if (!r.ok) throw new Error(r.reason);
  return r.at.toISOString();
};
const reason = (given: string, zone: string) => {
  const r = parseAppointment(given, zone);
  return r.ok ? null : r.reason;
};

describe("appointment times", () => {
  it("reads a wall-clock time in the stop's zone", () => {
    expect(at("2026-12-04T15:00", "America/Chicago")).toBe("2026-12-04T21:00:00.000Z");
    expect(at("2026-07-04T15:00:30", "America/Chicago")).toBe("2026-07-04T20:00:30.000Z");
    expect(at("2026-07-01T09:00", "Asia/Kolkata")).toBe("2026-07-01T03:30:00.000Z");
  });

  it("takes a time with an offset as that instant", () => {
    expect(at("2026-11-01T01:30:00-05:00", "America/New_York")).toBe("2026-11-01T06:30:00.000Z");
    expect(at("2026-12-04T21:00:00Z", "America/Chicago")).toBe("2026-12-04T21:00:00.000Z");
  });

  it("refuses a time the clocks skip or repeat, and dates that do not exist", () => {
    expect(reason("2026-03-08T02:30", "America/New_York")).toMatch(/does not exist/);
    expect(reason("2026-11-01T01:30", "America/New_York")).toMatch(/happens twice/);
    expect(reason("2026-02-30T10:00", "UTC")).toMatch(/must be/);
    expect(reason("2026-12-04 15:00", "UTC")).toMatch(/must be/);
    expect(reason("2026-12-04T24:00", "UTC")).toMatch(/must be/);
  });

  it("shows an instant as local time with its offset", () => {
    expect(formatInZone(new Date("2026-12-04T21:00:00Z"), "America/Chicago")).toBe(
      "2026-12-04T15:00:00-06:00",
    );
    expect(formatInZone(new Date("2026-07-04T20:00:00Z"), "America/Chicago")).toBe(
      "2026-07-04T15:00:00-05:00",
    );
    expect(formatInZone(new Date("2026-07-01T03:30:00Z"), "Asia/Kolkata")).toBe("2026-07-01T09:00:00+05:30");
    expect(formatInZone(new Date("2026-07-01T03:30:00Z"), "UTC")).toBe("2026-07-01T03:30:00+00:00");
  });
});
