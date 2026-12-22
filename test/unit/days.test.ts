import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hourIn, midnight } from "../../src/fleet/days.js";
import { localDay } from "../../src/ifta/distance.js";

const at = (day: string, zone: string, plus = 0) => new Date(midnight(day, zone, plus)).toISOString();

describe("a day's first moment in a zone", () => {
  it("takes names and offsets as Node reads them", () => {
    expect(at("2026-12-22", "America/Chicago")).toBe("2026-12-22T06:00:00.000Z");
    expect(at("2026-12-22", "US/Central")).toBe("2026-12-22T06:00:00.000Z");
    expect(at("2026-12-22", "-05:00")).toBe("2026-12-22T05:00:00.000Z");
    expect(at("2026-12-22", "+05:30")).toBe("2026-12-21T18:30:00.000Z");
    expect(at("2026-12-31", "UTC", 1)).toBe("2027-01-01T00:00:00.000Z");
    expect(at("0001-01-01", "America/Chicago")).toBe("0001-01-01T00:00:00.000Z");
    expect(at("9999-12-31", "UTC", 1)).toBe("+010000-01-01T00:00:00.000Z");
  });

  it("parts one day from the next, also where the clocks change that day", () => {
    // Cuba and Chile change theirs at midnight: a day starts twice, or at 1.
    for (const zone of ["America/Chicago", "America/Havana", "America/Santiago", "Africa/Cairo"]) {
      for (let k = 0; k < 365; k++) {
        const day = new Date(Date.UTC(2026, 0, 1 + k)).toISOString().slice(0, 10);
        const ms = midnight(day, zone);
        expect(localDay(new Date(ms), zone), zone).toBe(day);
        expect(localDay(new Date(ms - 1), zone) < day, `${zone} ${day}`).toBe(true);
      }
    }
  });

  it("tells the hour", () => {
    expect(hourIn(new Date("2026-12-22T06:10:00Z"), "US/Central")).toBe(0);
    expect(hourIn(new Date("2026-12-22T11:10:00Z"), "-05:00")).toBe(6);
  });
});

it("never hands the database a time zone", () => {
  // It refuses or misreads some of the names a terminal or stop may have.
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  const uses = files.flatMap((f) =>
    readFileSync(`src/${f}`, "utf8")
      .split("\n")
      .filter((line) => /at time zone|\btimezone\(/i.test(line) && !line.trimStart().startsWith("//"))
      .map((line) => `${f}: ${line.trim()}`),
  );
  expect(files.length).toBeGreaterThan(100);
  expect(uses).toEqual([]);
});
