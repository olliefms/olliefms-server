import { describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { stateTimeZone } from "../../src/geocoding/stateZones.js";
import { positionWriteAs } from "../../src/policy/positions.js";
import { distanceMeters, judgeStop } from "../../src/positions/geofence.js";

const FENCE = { lat: 35, lng: -90, radius: 400 };
const at = (min: number) => new Date(Date.UTC(2026, 11, 6, 12, min));
const north = (meters: number) => ({ lat: 35 + meters / 111_320, lng: -90 });
const DWELL = 120_000;

describe("judgeStop", () => {
  it("arrives at the first point of a stay that lasts the dwell time", () => {
    const points = [
      { recordedAt: at(0), ...north(2000) },
      { recordedAt: at(1), ...north(100) },
      { recordedAt: at(2), ...north(450) }, // edge: neither ends nor starts the stay
      { recordedAt: at(4), ...north(50) },
    ];
    expect(judgeStop(points, FENCE, { arrival: null, since: at(0) }, DWELL, true)).toEqual({
      arrival: at(1),
    });
  });

  it("does not arrive for a truck passing through, and leaves only after the dwell outside", () => {
    const passing = [
      { recordedAt: at(0), ...north(100) },
      { recordedAt: at(1), ...north(1000) },
      { recordedAt: at(3), ...north(100) },
    ];
    expect(judgeStop(passing, FENCE, { arrival: null, since: at(0) }, DWELL, true)).toEqual({});
    const leaving = [
      { recordedAt: at(10), ...north(1000) },
      { recordedAt: at(11), ...north(100) },
      { recordedAt: at(13), ...north(1000) },
    ];
    expect(judgeStop(leaving, FENCE, { arrival: at(0), since: at(0) }, DWELL, true)).toEqual({});
    expect(judgeStop(leaving, FENCE, { arrival: at(0), since: at(0) }, 0, true)).toEqual({
      departure: at(10),
    });
    expect(judgeStop(leaving, FENCE, { arrival: at(0), since: at(0) }, 0, false)).toEqual({});
  });

  it("ignores points before the stop could be reached", () => {
    const points = [
      { recordedAt: at(0), ...north(10) },
      { recordedAt: at(5), ...north(10) },
    ];
    expect(judgeStop(points, FENCE, { arrival: null, since: at(1) }, DWELL, true)).toEqual({});
  });

  it("measures great-circle distance", () => {
    expect(Math.round(distanceMeters(35, -90, 35 + 1000 / 111_320, -90))).toBeGreaterThan(995);
    expect(Math.round(distanceMeters(35, -90, 35 + 1000 / 111_320, -90))).toBeLessThan(1005);
  });
});

describe("stateTimeZone", () => {
  it("gives a one-zone state its zone and a split state none", () => {
    expect(stateTimeZone("US", "ga")).toBe("America/New_York");
    expect(stateTimeZone("US", "CO")).toBe("America/Denver");
    expect(stateTimeZone("US", "TX")).toBeNull();
    expect(stateTimeZone("US", "AZ")).toBeNull();
    expect(stateTimeZone("PR", "San Juan")).toBe("America/Puerto_Rico");
    expect(stateTimeZone("CA", "ON")).toBeNull();
  });
});

describe("positionWriteAs", () => {
  const token = (scopes: string[], driverProfileId?: string) =>
    ({ kind: "token", principalId: "p", scopes, ...(driverProfileId ? { driverProfileId } : {}) }) as never;
  it("attributes a :self caller's points and refuses any it names", () => {
    expect(positionWriteAs(token([SCOPE.positionsWriteSelf], "d1"), false)).toEqual({
      source: "driver",
      truckId: null,
      driverId: "d1",
    });
    expect(
      positionWriteAs(
        { kind: "device", principalId: "x", truckId: "t1", scopes: [SCOPE.positionsWriteSelf] } as never,
        false,
      ),
    ).toEqual({ source: "device", truckId: "t1", driverId: null });
    expect(positionWriteAs(token([SCOPE.positionsWriteSelf], "d1"), true)).toMatchObject({ status: 422 });
    expect(positionWriteAs(token([SCOPE.positionsWriteSelf]), false)).toMatchObject({ status: 422 });
    expect(positionWriteAs(token([SCOPE.positionsWrite]), true)).toEqual({ source: "integration" });
    expect(positionWriteAs(token([SCOPE.tripsRead]), false)).toMatchObject({ status: 403 });
  });
});
