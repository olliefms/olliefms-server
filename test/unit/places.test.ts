import { describe, expect, it } from "vitest";
import { placeNear } from "../../src/geocoding/places.js";

// The bundled towns (docs/design/place-names.md).

describe("placeNear", () => {
  it("names the town a point lies in, by its everyday name", () => {
    expect(placeNear(35.61, -88.81)).toBe("Jackson, TN");
    expect(placeNear(36.16, -86.78)).toBe("Nashville, TN");
    expect(placeNear(38.25, -85.76)).toBe("Louisville, KY");
    expect(placeNear(39.77, -86.16)).toBe("Indianapolis, IN");
    expect(placeNear(46.0, -112.53)).toBe("Butte, MT");
    expect(placeNear(37.77, -122.42)).toBe("San Francisco, CA");
    expect(placeNear(37.8, -122.27)).toBe("Oakland, CA");
    expect(placeNear(21.31, -157.86)).toBe("Honolulu, HI");
    expect(placeNear(18.45, -66.07)).toBe("San Juan, PR");
    expect(placeNear(18.34, -64.93)).toBe("Charlotte Amalie, VI");
    expect(placeNear(38.04, -84.5)).toBe("Lexington, KY");
    expect(placeNear(43.61, -116.2)).toBe("Boise, ID");
    expect(placeNear(71.29, -156.79)).toBe("Utqiaġvik, AK");
  });

  it("names the town itself, not the city beside it", () => {
    expect(placeNear(40.72, -74.05)).toBe("Jersey City, NJ");
    expect(placeNear(40.7, -74.15)).toBe("Newark, NJ");
    expect(placeNear(39.94, -75.11)).toBe("Camden, NJ");
    expect(placeNear(41.49, -90.57)).toBe("Rock Island, IL");
  });

  it("names the nearest town on the open road", () => {
    expect(placeNear(35.45, -89.3)).toBe("Brownsville, TN");
    expect(placeNear(40.7, -117.2)).toBe("Battle Mountain, NV");
  });

  it("stays on the point's side of a border", () => {
    expect(placeNear(31.76, -106.49)).toBe("El Paso, TX");
    expect(placeNear(31.75, -106.48)).toBe("El Paso, TX");
    expect(placeNear(25.9, -97.5)).toBe("Brownsville, TX");
    expect(placeNear(28.71, -100.5)).toBe("Eagle Pass, TX");
    expect(placeNear(48.996, -122.735)).toBe("Blaine, WA");
    expect(placeNear(45.19, -67.28)).toBe("Calais, ME");
    expect(placeNear(26.6, -97.23)).toBe("Brownsville, TX");
    expect(placeNear(31.69, -106.42)).toBe("Ciudad Juárez, CHH");
    expect(placeNear(42.33, -83.05)).toBe("Detroit, MI");
    expect(placeNear(42.3, -83.02)).toBe("Windsor, ON");
  });

  it("is null where no town is near", () => {
    expect(placeNear(27, -90)).toBeNull();
    expect(placeNear(39.3, -117.0)).toBeNull();
    expect(placeNear(51.5, -0.1)).toBeNull();
  });
});
