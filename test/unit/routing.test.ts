import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  believable,
  legsOf,
  loadLegsOf,
  loadSuggestionOf,
  type PathStop,
  type RoutedLeg,
  roundPoint,
  suggestionOf,
} from "../../src/routing/legs.js";
import { RouterUnavailable, valhallaRouter } from "../../src/routing/valhalla.js";

const A = { lat: 32.78, lng: -96.8 };
const B = { lat: 35.15, lng: -90.05 };

const stop = (type: string, loadId: string | null = null, hazmat = false): PathStop => ({
  id: `${type}-${loadId}`,
  type,
  loadId,
  hazmat,
  at: A,
});
const loaded = (...stops: PathStop[]) => legsOf(stops, A).map((l) => l.loaded);

describe("which legs are loaded", () => {
  it("is from a load's pickup to its last delivery", () => {
    expect(
      loaded(stop("terminal"), stop("pickup", "x"), stop("fuel"), stop("delivery", "x"), stop("terminal")),
    ).toEqual([false, false, true, true, false]);
  });

  it("leaves the empty run between two loads out, and one load inside another in", () => {
    expect(
      loaded(stop("pickup", "x"), stop("delivery", "x"), stop("pickup", "y"), stop("delivery", "y")),
    ).toEqual([false, true, false, true]);
    expect(
      loaded(stop("pickup", "x"), stop("pickup", "y"), stop("delivery", "y"), stop("delivery", "x")),
    ).toEqual([false, true, true, true]);
  });

  it("takes a load on or hands it over at a relay", () => {
    expect(loaded(stop("terminal"), stop("relay"), stop("delivery", "x"))).toEqual([false, false, true]);
    expect(loaded(stop("pickup", "x"), stop("relay"), stop("terminal"))).toEqual([false, true, false]);
    expect(loaded(stop("terminal"), stop("relay"), stop("relay"), stop("terminal"))).toEqual([
      false,
      false,
      true,
      false,
    ]);
  });

  it("counts freight with no relay as aboard from the start, or to the end", () => {
    expect(loaded(stop("terminal"), stop("delivery", "x"))).toEqual([false, true]);
    expect(loaded(stop("pickup", "x"), stop("terminal"))).toEqual([false, true]);
    // Preloaded at the trip before's last stop: the drive to the first delivery too.
    expect(loaded(stop("delivery", "x"), stop("delivery", "x"))).toEqual([true, true]);
  });

  it("loads nothing on a run of empty trailers", () => {
    expect(loaded(stop("empty_move"), stop("empty_move"))).toEqual([false, false]);
  });

  it("is hazardous only while the hazardous load is aboard", () => {
    const legs = legsOf(
      [stop("pickup", "x", true), stop("delivery", "x", true), stop("pickup", "y"), stop("delivery", "y")],
      A,
    );
    expect(legs.map((l) => l.hazmat)).toEqual([false, true, false, false]);
  });
});

describe("the miles suggested", () => {
  const leg = (miles: number | null, isLoaded: boolean, why: RoutedLeg["why"] = null): RoutedLeg => ({
    stopId: "s",
    from: A,
    to: B,
    loaded: isLoaded,
    hazmat: false,
    miles,
    why,
  });

  it("adds before it rounds", () => {
    const s = suggestionOf([leg(10.04, false), leg(100.04, true), leg(100.04, true)]);
    expect(s).toMatchObject({ loaded: 200.1, deadhead: 10, status: "ready", issues: [] });
  });

  it("gives what is known and says what is not", () => {
    expect(suggestionOf([leg(null, false, "no_previous_trip"), leg(450, true)])).toMatchObject({
      loaded: 450,
      deadhead: null,
      status: "incomplete",
      issues: ["no_previous_trip"],
    });
    expect(suggestionOf([leg(5, false), leg(450, true), leg(null, true, "waiting")])).toMatchObject({
      loaded: null,
      deadhead: 5,
      status: "pending",
    });
    expect(suggestionOf([leg(5, false)])).toBeNull();
  });

  it("does not believe a route shorter than the straight line", () => {
    expect(believable(450, A, B)).toBe(true);
    expect(believable(300, A, B)).toBe(false);
    expect(believable(0.1, A, { lat: 32.79, lng: -96.8 })).toBe(true);
  });

  it("keeps places to about a metre, with one zero", () => {
    expect(roundPoint({ lat: 32.7800049, lng: -0.000001 })).toEqual({ lat: 32.78, lng: 0 });
    expect(Object.is(roundPoint({ lat: -0.000001, lng: 0 }).lat, 0)).toBe(true);
  });
});

describe("the miles suggested for a load", () => {
  const load = (...types: string[]) => loadLegsOf(types.map((type) => stop(type, "x", true)));
  const withMiles = (legs: ReturnType<typeof load>, miles: Array<number | null>): RoutedLeg[] =>
    legs.map((l, i) => ({ ...l, miles: miles[i] ?? null, why: miles[i] == null ? "waiting" : null }));

  it("start at its first stop, hazardous while it is aboard", () => {
    expect(load("pickup")).toEqual([]);
    expect(load("pickup", "pickup", "delivery").map((l) => l.hazmat)).toEqual([true, true]);
  });

  it("add before rounding, and are never a part of the whole", () => {
    const legs = load("pickup", "delivery", "delivery");
    expect(loadSuggestionOf(withMiles(legs, [100.04, 100.04]), true)).toMatchObject({
      miles: 200.1,
      status: "ready",
    });
    expect(loadSuggestionOf(withMiles(legs, [100, null]), true)).toMatchObject({
      miles: null,
      status: "pending",
    });
    expect(loadSuggestionOf(withMiles(legs, [100, 50]), false)).toMatchObject({
      miles: null,
      status: "incomplete",
      issues: ["no_delivery"],
    });
    expect(loadSuggestionOf([], true)).toBeNull();
  });
});

describe("the Valhalla client", () => {
  const answering = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const router = valhallaRouter({
      baseUrl: "http://valhalla:8002/",
      userAgent: "olliefms-server/test",
      fetch: async (url, init) => {
        seen.push({ url, body: JSON.parse(String(init?.body)) });
        return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
      },
    });
    return { router, seen };
  };

  it("asks for a truck's route in miles, and sends only the two places and hazmat", async () => {
    const { router, seen } = answering(200, {
      trip: { units: "miles", summary: { length: 452.3, time: 1 } },
    });
    expect(await router.miles(A, B, true)).toBe(452.3);
    expect(seen).toEqual([
      {
        url: "http://valhalla:8002/route",
        body: {
          locations: [
            { lat: A.lat, lon: A.lng, search_cutoff: 5000 },
            { lat: B.lat, lon: B.lng, search_cutoff: 5000 },
          ],
          costing: "truck",
          costing_options: { truck: expect.objectContaining({ hazmat: true, height: 4.11, weight: 36.29 }) },
          units: "miles",
          directions_type: "none",
        },
      },
    ]);
  });

  it("takes only Valhalla's word for no route", async () => {
    for (const code of [154, 170, 171, 442]) {
      const { router } = answering(400, { error_code: code, error: "no" });
      expect(await router.miles(A, B, false)).toBeNull();
    }
    for (const [status, body] of [
      [400, { error_code: 112 }],
      [400, "<html>"],
      [404, { error_code: 106 }],
      [500, "oops"],
      [200, "<html>"],
      [200, { trip: { units: "kilometers", summary: { length: 700 } } }],
      [200, { trip: { units: "miles", summary: {} } }],
    ] as const) {
      const { router } = answering(status, body);
      await expect(router.miles(A, B, false)).rejects.toBeInstanceOf(RouterUnavailable);
    }
  });

  it("passes on how long a busy service asks to wait", async () => {
    const { router } = answering(429, {}, { "retry-after": "30" });
    const err = await router.miles(A, B, false).catch((e) => e);
    expect(err.retryAfterMs).toBeGreaterThan(29_000);
    expect(err.retryAfterMs).toBeLessThanOrEqual(30_000);
  });
});

describe("VALHALLA_URL", () => {
  const env = {
    DATABASE_URL: "postgres://x/y",
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:3000",
    RP_ID: "localhost",
  };
  it("is off unless set, and takes no credentials", () => {
    expect(loadConfig(env).routing).toBeNull();
    expect(loadConfig({ ...env, VALHALLA_URL: "http://valhalla:8002/" }).routing).toEqual({
      valhallaUrl: "http://valhalla:8002",
    });
    expect(() => loadConfig({ ...env, VALHALLA_URL: "http://a:b@valhalla:8002" })).toThrow(/VALHALLA_URL/);
  });
});
