import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  believable,
  legsOf,
  loadLegsOf,
  loadSuggestionOf,
  type MilesField,
  type PathStop,
  type RoutedLeg,
  refill,
  reviewOf,
  roundPoint,
  suggestionOf,
} from "../../src/routing/legs.js";
import { decodeLine, encodeLine, MAX_LINE_POINTS, splitLine, thinLine } from "../../src/routing/line.js";
import { openRouteServiceRouter } from "../../src/routing/openrouteservice.js";
import { osrmRouter } from "../../src/routing/osrm.js";
import { type Pace, paceOf, secondsLeft } from "../../src/routing/pace.js";
import { currentLeg, routeView } from "../../src/routing/route.js";
import { type RouteProvider, RouterUnavailable } from "../../src/routing/router.js";
import { valhallaRouter } from "../../src/routing/valhalla.js";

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

// A service that gives one answer, and what it was asked.
const service = (status: number, body: unknown, headers: Record<string, string> = {}) => {
  const seen: Array<{ url: string; body: unknown; authorization: string | null }> = [];
  const opts = {
    baseUrl: "http://router:8002/",
    userAgent: "olliefms-server/test",
    fetch: async (url: string, init?: RequestInit) => {
      seen.push({
        url,
        body: init?.body ? JSON.parse(String(init.body)) : null,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
    },
  };
  return { opts, seen };
};

describe("the Valhalla client", () => {
  const answering = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const { opts, seen } = service(status, body, headers);
    return { router: valhallaRouter(opts), seen };
  };

  it("asks for a truck's route in miles, and sends only the two places and hazmat", async () => {
    const { router, seen } = answering(200, {
      trip: {
        units: "miles",
        summary: { length: 452.3, time: 1 },
        legs: [
          {
            shape: encodeLine([A, B], 6),
            maneuvers: [
              { length: 452, time: 28_000 },
              { length: 0.3, time: 60 },
              { length: 0, time: 0 },
            ],
          },
        ],
      },
    });
    const road = await router.route(A, B, true);
    expect(road).toMatchObject({ miles: 452.3, line: [A, B] });
    expect(road?.pace[0]).toEqual([0, 0]);
    expect(road?.pace.at(-1)).toEqual([452.3, 28_060]);
    expect(seen).toEqual([
      {
        url: "http://router:8002/route",
        authorization: null,
        body: {
          locations: [
            { lat: A.lat, lon: A.lng, search_cutoff: 5000 },
            { lat: B.lat, lon: B.lng, search_cutoff: 5000 },
          ],
          costing: "truck",
          costing_options: {
            truck: expect.objectContaining({ hazmat: true, height: 4.11, weight: 36.28 }),
          },
          units: "miles",
          directions_type: "maneuvers",
        },
      },
    ]);
  });

  it("takes only Valhalla's word for no route", async () => {
    for (const code of [154, 170, 171, 442]) {
      const { router } = answering(400, { error_code: code, error: "no" });
      expect(await router.route(A, B, false)).toBeNull();
    }
    for (const [status, body] of [
      [400, { error_code: 112 }],
      [400, "<html>"],
      [404, { error_code: 106 }],
      [500, "oops"],
      [200, "<html>"],
      [200, { trip: { units: "kilometers", summary: { length: 700 } } }],
      [200, { trip: { units: "miles", summary: {} } }],
      [200, { trip: { units: "miles", summary: { length: 5 }, legs: [{}] } }],
      [200, { trip: { units: "miles", summary: { length: 5 }, legs: [{ shape: "not a line" }] } }],
    ] as const) {
      const { router } = answering(status, body);
      await expect(router.route(A, B, false)).rejects.toBeInstanceOf(RouterUnavailable);
    }
  });

  it("passes on how long a busy service asks to wait", async () => {
    const { router } = answering(429, {}, { "retry-after": "30" });
    const err = await router.route(A, B, false).catch((e) => e);
    expect(err.retryAfterMs).toBeGreaterThan(29_000);
    expect(err.retryAfterMs).toBeLessThanOrEqual(30_000);
  });
});

describe("a service's times", () => {
  const roads = (steps: unknown) => {
    const line = encodeLine([A, B], 6);
    return [
      valhallaRouter(
        service(200, {
          trip: { units: "miles", summary: { length: 450 }, legs: [{ shape: line, maneuvers: steps }] },
        }).opts,
      ),
      osrmRouter(
        service(200, { code: "Ok", routes: [{ distance: 724_000, geometry: line, legs: [{ steps }] }] }).opts,
      ),
      openRouteServiceRouter({
        ...service(200, {
          routes: [{ summary: { distance: 450 }, geometry: encodeLine([A, B]), segments: [{ steps }] }],
        }).opts,
        apiKey: "k3y",
      }),
    ];
  };

  it("never cost a route when garbled", async () => {
    for (const steps of [{}, [null], "x", 5, [{ length: "x", distance: {}, time: 1, duration: 1 }]]) {
      for (const r of roads(steps)) expect(await r.route(A, B, false)).toMatchObject({ pace: [] });
    }
  });

  it("are held to a truck's on Valhalla's fastest roads, with no top speed asked for", async () => {
    // 60 miles at 75 mph, and 10 at 30.
    const [valhalla] = roads([
      { length: 60, time: 2_880 },
      { length: 10, time: 1_200 },
    ]);
    const pace = (await valhalla?.route(A, B, false))?.pace;
    expect(pace?.at(-1)?.[1]).toBeCloseTo(3_584 + 1_200, -1);
    // To within a minute, between the distances kept.
    expect(Math.abs((secondsLeft(pace, 10, 70) ?? 0) - 1_200)).toBeLessThan(60);
  });
});

describe("the OSRM client", () => {
  it("asks for the whole line, and gives metres as miles", async () => {
    const { opts, seen } = service(200, {
      code: "Ok",
      routes: [
        {
          distance: 16093.44,
          geometry: encodeLine([A, B], 6),
          legs: [
            {
              steps: [
                { distance: 16093.44, duration: 900 },
                { distance: 0, duration: 0 },
              ],
            },
          ],
        },
      ],
    });
    const road = await osrmRouter(opts).route(A, B, true);
    expect(road).toMatchObject({ miles: 10, line: [A, B] });
    expect(road?.pace.at(-1)).toEqual([10, 900]);
    expect(seen).toEqual([
      {
        url:
          "http://router:8002/route/v1/driving/-96.8,32.78;-90.05,35.15?overview=full&geometries=polyline6" +
          "&steps=true&radiuses=5000;5000",
        body: null,
        authorization: null,
      },
    ]);
  });

  it("takes only OSRM's word for no route", async () => {
    for (const code of ["NoRoute", "NoSegment"]) {
      expect(await osrmRouter(service(400, { code }).opts).route(A, B, false)).toBeNull();
    }
    for (const [status, body] of [
      [400, { code: "InvalidQuery" }],
      [502, "<html>"],
      [200, { code: "Ok", routes: [] }],
    ] as const) {
      await expect(osrmRouter(service(status, body).opts).route(A, B, false)).rejects.toBeInstanceOf(
        RouterUnavailable,
      );
    }
  });
});

describe("the openrouteservice client", () => {
  const router = (s: ReturnType<typeof service>, everyMs = 0) =>
    openRouteServiceRouter({ ...s.opts, apiKey: "k3y", everyMs });

  it("asks for a truck's route with its key, and sends only the two places and hazmat", async () => {
    const s = service(200, { routes: [{ summary: { distance: 452.3 }, geometry: encodeLine([A, B]) }] });
    // With no steps in the answer, no time.
    expect(await router(s).route(A, B, true)).toEqual({ miles: 452.3, line: [A, B], pace: [] });
    expect(s.seen).toEqual([
      {
        url: "http://router:8002/v2/directions/driving-hgv/json",
        authorization: "k3y",
        body: {
          coordinates: [
            [A.lng, A.lat],
            [B.lng, B.lat],
          ],
          radiuses: [5000, 5000],
          units: "mi",
          instructions: true,
          options: {
            vehicle_type: "hgv",
            profile_params: {
              restrictions: {
                height: 4.11,
                width: 2.59,
                length: 21.64,
                weight: 36.28,
                axleload: 9.07,
                hazmat: true,
              },
            },
          },
        },
      },
    ]);
  });

  it("raises its European truck speeds to what trucks do here", async () => {
    const timeOf = async (kmh: number, miles = 2) => {
      const seconds = (miles * 1609.344 * 3.6) / kmh;
      const s = service(200, {
        routes: [
          {
            summary: { distance: miles },
            geometry: encodeLine([A, B]),
            segments: [{ steps: [{ distance: miles, duration: seconds }, { duration: 0 }] }],
          },
        ],
      });
      const road = await router(s).route(A, B, false);
      return Math.round((miles * 1609.344 * 3.6) / (road?.pace.at(-1)?.[1] as number));
    };
    const speeds = await Promise.all([30, 60, 70, 80, 90].map((kmh) => timeOf(kmh)));
    for (const [i, kmh] of [30, 60, 78.5, 97, 97].entries())
      expect(Math.abs((speeds[i] ?? 0) - kmh)).toBeLessThan(2);
    // A long way on one main road is in the country.
    expect(await Promise.all([40, 60, 80].map((kmh) => timeOf(kmh, 40)))).toEqual([40, 80, 97]);
  });

  it("takes only its word for no route, and a used up allowance for busy", async () => {
    for (const [status, code] of [
      [400, 2004],
      [404, 2009],
      [404, 2010],
    ] as const) {
      expect(await router(service(status, { error: { code } })).route(A, B, false)).toBeNull();
    }
    for (const [status, body] of [
      [403, { error: "Quota exceeded" }],
      [429, { error: "Rate limit exceeded" }],
      [404, "<html>"],
      [400, { error: null }],
      [200, { routes: [] }],
      [200, { routes: [{ summary: { distance: 1e6 }, geometry: encodeLine([A, B]) }] }],
    ] as const) {
      await expect(router(service(status, body)).route(A, B, false)).rejects.toBeInstanceOf(
        RouterUnavailable,
      );
    }
  });

  describe("when an allowance is used up", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
    afterEach(() => void vi.useRealTimers());

    // Asks twice, and again when the wait is over: how long the wait was, in
    // seconds, and how many of the first two questions were sent.
    const refusing = async (status: number, headers: Record<string, string> = {}, everyMs = 1) => {
      let asked = 0;
      const r = openRouteServiceRouter({
        baseUrl: "https://ors.example",
        userAgent: "test",
        apiKey: "k3y",
        everyMs,
        fetch: async () => {
          asked += 1;
          return new Response(JSON.stringify({ error: "Quota exceeded" }), { status, headers });
        },
      });
      const first = await r.route(A, B, false).catch((e) => e);
      const second = await r.route(B, A, false).catch((e) => e);
      expect(first).toBeInstanceOf(RouterUnavailable);
      expect(second).toBeInstanceOf(RouterUnavailable);
      expect(second.message).toContain(`HTTP ${status}`);
      const sent = asked;
      const wait = first.retryAfterMs ?? 0;
      vi.setSystemTime(Date.now() + wait + 1);
      await r.route(A, B, false).catch(() => {});
      expect(asked).toBe(sent + 1);
      return { seconds: Math.round(wait / 1000), sent };
    };
    const inSeconds = (s: number) => String(Math.floor(Date.now() / 1000) + s);

    it("asks nothing more until the wait is over, and an hour at most", async () => {
      const day = await refusing(403, { "x-ratelimit-reset": inSeconds(1800) });
      expect(day.sent).toBe(1);
      expect(day.seconds).toBeGreaterThan(1797);
      expect(day.seconds).toBeLessThanOrEqual(1800);
      expect(await refusing(403, { "x-ratelimit-reset": inSeconds(80_000) })).toEqual({
        seconds: 3600,
        sent: 1,
      });
      expect(await refusing(403)).toEqual({ seconds: 900, sent: 1 });
      expect(await refusing(403, { "retry-after": "0" })).toEqual({ seconds: 900, sent: 1 });
      expect(await refusing(429, { "retry-after": "86400" })).toEqual({ seconds: 3600, sent: 1 });
    });

    it("waits a minute for the minute's, whenever the day's starts afresh", async () => {
      expect(await refusing(429, { "x-ratelimit-reset": inSeconds(70_000) })).toEqual({
        seconds: 60,
        sent: 1,
      });
    });

    it("says once a day that little is left, and only of the hosted service", async () => {
      const said: string[] = [];
      let left = 502;
      let reset = inSeconds(3600);
      const asks = (everyMs: number) =>
        openRouteServiceRouter({
          baseUrl: "https://ors.example",
          userAgent: "test",
          apiKey: "k3y",
          everyMs,
          warn: (message) => said.push(message),
          fetch: async () => {
            left -= 1;
            return new Response(
              JSON.stringify({ routes: [{ summary: { distance: 5 }, geometry: encodeLine([A, B]) }] }),
              {
                headers: {
                  "x-ratelimit-limit": "2000",
                  "x-ratelimit-remaining": String(left),
                  "x-ratelimit-reset": reset,
                },
              },
            );
          },
        });
      const hosted = asks(1);
      await hosted.route(A, B, false);
      await hosted.route(A, B, false);
      expect(said).toEqual([]);
      await hosted.route(A, B, false);
      await hosted.route(A, B, false);
      expect(said).toHaveLength(1);
      expect(said[0]).toContain("499 of 2000 requests left");

      vi.setSystemTime(Date.now() + 3_601_000);
      reset = inSeconds(86_400);
      await hosted.route(A, B, false);
      expect(said).toHaveLength(2);

      await asks(0).route(A, B, false);
      expect(said).toHaveLength(2);
    });

    it("holds nothing for a broken answer, or for one's own service", async () => {
      expect((await refusing(502)).sent).toBe(2);
      expect((await refusing(403, { "x-ratelimit-reset": inSeconds(1800) }, 0)).sent).toBe(2);
      expect((await refusing(503, { "retry-after": "30" }, 0)).sent).toBe(2);
    });
  });

  it("waits between questions", async () => {
    const s = service(200, { routes: [{ summary: {}, geometry: encodeLine([A, A]) }] });
    const r = router(s, 60);
    const began = Date.now();
    expect(await r.route(A, A, false)).toMatchObject({ miles: 0 });
    await r.route(A, A, false);
    await r.route(A, A, false);
    expect(Date.now() - began).toBeGreaterThanOrEqual(110);
  });
});

describe("a route's line", () => {
  it("is encoded as everybody does", () => {
    // The example of the format's own documentation.
    const points = [
      { lat: 38.5, lng: -120.2 },
      { lat: 40.7, lng: -120.95 },
      { lat: 43.252, lng: -126.453 },
    ];
    expect(encodeLine(points)).toBe("_p~iF~ps|U_ulLnnqC_mqNvxq`@");
    expect(decodeLine("_p~iF~ps|U_ulLnnqC_mqNvxq`@")).toEqual(points);
    expect(decodeLine(encodeLine([{ lat: -89.999999, lng: 179.999999 }], 6), 6)).toEqual([
      { lat: -89.999999, lng: 179.999999 },
    ]);
  });

  it("is refused when it is cut short or off the earth", () => {
    expect(decodeLine("_p~iF~ps|U_")).toBeNull();
    expect(decodeLine("_p~iF")).toBeNull();
    expect(decodeLine(encodeLine([{ lat: 95, lng: 0 }]))).toBeNull();
    expect(decodeLine("~".repeat(100))).toBeNull();
  });

  it("keeps its bends when thinned, and is never too long to send", () => {
    const corner = [A, { lat: A.lat, lng: -96.7 }, { lat: 33, lng: -96.7 }];
    const between = corner.flatMap((p, i) => {
      const q = corner[i + 1];
      return q ? [p, { lat: (p.lat + q.lat) / 2, lng: (p.lng + q.lng) / 2 }] : [p];
    });
    expect(thinLine(between)).toEqual(corner);
    const wild = Array.from({ length: 50_000 }, (_, i) => ({
      lat: 35 + Math.sin(i * 1.7) * 0.01,
      lng: -120 + i * 0.0008,
    }));
    const thin = thinLine(wild);
    expect(thin.length).toBeLessThanOrEqual(MAX_LINE_POINTS);
    expect([thin[0], thin.at(-1)]).toEqual([wild[0], wild.at(-1)]);
  });

  it("is cut where the truck is nearest", () => {
    const line = [
      { lat: 32, lng: -96.8 },
      { lat: 33, lng: -96.8 },
      { lat: 34, lng: -96.8 },
    ];
    const cut = splitLine(line, { lat: 33.5, lng: -96.79 });
    expect(cut.driven).toEqual([...line.slice(0, 2), { lat: 33.5, lng: -96.8 }]);
    expect(cut.ahead).toEqual([{ lat: 33.5, lng: -96.8 }, line[2]]);
    expect(cut.left).toBeCloseTo(0.25, 4);
    expect(cut.metersOff).toBeCloseTo(927, -1);
    expect(splitLine([A, A], B)).toMatchObject({ left: 0, driven: [A, A], ahead: [A, A] });
  });
});

describe("how long a road takes", () => {
  it("knows the slow miles at the end from the rest", () => {
    const pace = paceOf([
      { miles: 300, seconds: 18_000 },
      { miles: 5, seconds: 900 },
    ]);
    expect(pace.at(-1)).toEqual([305, 18_900]);
    expect(pace.length).toBeLessThan(35);
    expect(secondsLeft(pace, 305, 305)).toBe(18_900);
    expect(secondsLeft(pace, 2, 305)).toBeCloseTo(360, -1);
    expect(secondsLeft(pace, 105, 305)).toBeCloseTo(6_900, -2);
    expect(secondsLeft(pace, 0, 305)).toBe(0);
    // Farther off than the road is long.
    expect(secondsLeft(pace, 610, 305)).toBe(37_800);
  });

  it("never grows shorter with more miles left", () => {
    const pace = paceOf(
      Array.from({ length: 900 }, (_, i) => ({ miles: i % 3, seconds: (i % 7) * 40 + 60 })),
    );
    for (const [i, [miles, seconds]] of pace.entries()) {
      if (i === 0) continue;
      expect(miles).toBeGreaterThan(pace[i - 1]?.[0] as number);
      expect(seconds).toBeGreaterThanOrEqual(pace[i - 1]?.[1] as number);
    }
  });

  it("takes no time that can't be right for one", () => {
    for (const steps of [
      [],
      [{ miles: 100, seconds: 0 }],
      [{ miles: 100, seconds: 3_600 }],
      [{ miles: 10, seconds: Number.NaN }],
      [{ miles: 10, seconds: -5 }],
    ]) {
      expect(paceOf(steps)).toEqual([]);
    }
    expect(secondsLeft([], 5, 10)).toBeNull();
    expect(secondsLeft(null, 5, 10)).toBeNull();
    expect(secondsLeft(paceOf([{ miles: 0, seconds: 0 }]), 1, 0)).toBeNull();
  });
});

describe("a route on a map", () => {
  const at = (lat: number) => ({ lat, lng: -96.8 });
  const T = (h: number) => new Date(Date.UTC(2026, 11, 1, h));
  const leg = (stopId: string, from: number, to: number, extra: Partial<RoutedLeg> = {}): RoutedLeg => ({
    stopId,
    from: at(from),
    to: at(to),
    loaded: true,
    hazmat: false,
    miles: 100,
    why: null,
    line: [at(from), at((from + to) / 2), at(to)],
    provider: "valhalla",
    ...extra,
  });
  const legs = [leg("a", 31, 32), leg("b", 32, 33), leg("c", 33, 34)];
  const stops = (...times: Array<[number | null, number | null]>) =>
    ["a", "b", "c"].map((id, i) => ({
      id,
      arrivedAt: times[i]?.[0] == null ? null : T(times[i][0]),
      departedAt: times[i]?.[1] == null ? null : T(times[i][1]),
    }));
  const view = (over: Partial<Parameters<typeof routeView>[0]> = {}) => {
    const s = over.stops ?? stops([1, 2]);
    return routeView({
      provider: "valhalla",
      legs,
      stops: s,
      current: currentLeg(legs, s, T(0)),
      fix: null,
      asked: true,
      ...over,
    });
  };

  it("finds the leg being driven", () => {
    expect(currentLeg(legs, stops(), T(0))).toEqual({ at: 0, since: T(0) });
    expect(currentLeg(legs, stops(), null)).toBeNull();
    expect(currentLeg(legs, stops([1, null]), T(0))).toBeNull();
    expect(currentLeg(legs, stops([1, 2]), T(0))).toEqual({ at: 1, since: T(2) });
    expect(currentLeg(legs, stops([1, 2], [3, 4], [5, null]), T(0))).toBeNull();
  });

  it("cuts the current leg at the truck, and leaves the rest whole", () => {
    const v = view({ fix: { ...at(32.25), recordedAt: T(3) } });
    expect(v.status).toBe("ready");
    expect(v.legs.map((l) => [l.progress, l.fromStopId, l.driven !== null, l.ahead !== null])).toEqual([
      ["done", null, true, false],
      ["current", "a", true, true],
      ["ahead", "b", false, true],
    ]);
    expect(v.legs[1]?.driven?.coordinates).toEqual([
      [-96.8, 32],
      [-96.8, 32.25],
    ]);
    expect(v.truck).toEqual({
      recordedAt: T(3).toISOString(),
      onRoute: true,
      milesFromRoute: 0,
      milesToNextStop: 75,
      minutesToNextStop: null,
    });
  });

  it("says how long is left, driving, where the service did", () => {
    const pace: Pace = [
      [0, 0],
      [10, 1200],
      [100, 6600],
    ];
    const timed = (lat: number, lng = -96.8) =>
      view({
        legs: [legs[0], leg("b", 32, 33, { pace }), legs[2]] as RoutedLeg[],
        fix: { lat, lng, recordedAt: T(3) },
      }).truck;
    expect(timed(32.25)).toMatchObject({ milesToNextStop: 75, minutesToNextStop: 85 });
    expect(timed(32.95)).toMatchObject({ milesToNextStop: 5, minutesToNextStop: 10 });
    expect(timed(33)).toMatchObject({ milesToNextStop: 0, minutesToNextStop: 0 });
    const same = view({
      legs: [legs[0], leg("b", 33, 33, { miles: 0, provider: null }), legs[2]] as RoutedLeg[],
      fix: { ...at(33.01), recordedAt: T(3) },
    }).truck;
    expect(same).toMatchObject({ milesToNextStop: 0.7, minutesToNextStop: 2 });
    expect(timed(32.25, -95)).toMatchObject({ milesToNextStop: null, minutesToNextStop: null });
  });

  it("does not guess from a position before the leg, or far from the road", () => {
    const old = view({ fix: { ...at(32.25), recordedAt: T(1) } });
    expect(old.truck).toBeNull();
    expect(old.legs[1]).toMatchObject({ progress: "current", driven: null });
    const lost = view({ fix: { lat: 32.25, lng: -95, recordedAt: T(3) } });
    expect(lost.truck).toMatchObject({ onRoute: false, milesToNextStop: null });
    expect(lost.legs[1]?.driven).toBeNull();
    const detour = view({ fix: { lat: 32.25, lng: -96.76, recordedAt: T(3) } });
    expect(detour.truck).toMatchObject({ onRoute: false, milesFromRoute: 2.3, milesToNextStop: 75 });
    expect(detour.legs[1]?.driven).not.toBeNull();
  });

  it("never says a truck past the end of the road is there", () => {
    // 0.05 of a degree of latitude, about 3.5 miles, beyond the stop.
    const past = view({ fix: { ...at(33.05), recordedAt: T(3) } });
    expect(past.truck?.milesToNextStop).toBeCloseTo(3.5, 0);
  });

  it("draws a straight line where the road is not known, and says why", () => {
    const some = [
      leg("a", 31, 32, { from: null, miles: null, line: null, why: "no_previous_trip" }),
      leg("b", 32, 33, { miles: null, line: null, why: "waiting" }),
      leg("c", 33, 34, { miles: null, line: null, why: "no_route" }),
    ];
    const v = view({ legs: some });
    expect(v).toMatchObject({ status: "pending", attribution: null });
    expect(v.legs.map((l) => [l.kind, l.issue])).toEqual([
      [null, "no_previous_trip"],
      ["straight", "waiting"],
      ["straight", "no_route"],
    ]);
    expect(v.legs[2]?.ahead?.coordinates).toEqual([
      [-96.8, 33],
      [-96.8, 34],
    ]);
    expect(view({ legs: some, asked: false })).toMatchObject({
      status: "incomplete",
      legs: [{}, { issue: "not_known" }, {}],
    });
  });

  it("is all straight lines with no routing service, whatever was kept", () => {
    const v = view({ provider: null, fix: { ...at(32.25), recordedAt: T(3) } });
    expect(v).toMatchObject({ provider: null, status: "off", attribution: null, truck: null });
    expect(v.legs.every((l) => l.kind === "straight" && l.issue === null && l.miles === null)).toBe(true);
  });

  it("says whether hazardous freight chose the road, and credits who answered", () => {
    const by = (provider: RouteProvider, line = legs[0]?.line) =>
      view({ legs: [leg("a", 31, 32, { hazmat: true, provider, line: line ?? null })], provider: "osrm" });
    expect(by("osrm").legs[0]?.hazmat).toBe("not_checked");
    expect(by("valhalla").legs[0]?.hazmat).toBe("routed");
    expect(by("openrouteservice").attribution).toContain("HeiGIT");
    expect(view().legs[0]?.hazmat).toBe("none");
  });
});

describe("the routing service's settings", () => {
  const env = {
    DATABASE_URL: "postgres://x/y",
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:3000",
    RP_ID: "localhost",
  };
  it("are the built-in map's unless turned off or a service is named", () => {
    expect(loadConfig(env).routing).toEqual({ provider: "highways" });
    expect(loadConfig({ ...env, HIGHWAY_MAP: "on" }).routing).toEqual({ provider: "highways" });
    expect(loadConfig({ ...env, HIGHWAY_MAP: "on", ORS_API_KEY: "k" }).routing).toMatchObject({
      provider: "openrouteservice",
    });
    expect(() => loadConfig({ ...env, HIGHWAY_MAP: "yes" })).toThrow(/HIGHWAY_MAP/);
  });

  it("can be turned off, and take no credentials", () => {
    expect(loadConfig({ ...env, HIGHWAY_MAP: "off" }).routing).toBeNull();
    expect(loadConfig({ ...env, VALHALLA_URL: "http://valhalla:8002/" }).routing).toEqual({
      provider: "valhalla",
      url: "http://valhalla:8002",
      apiKey: null,
      standIn: true,
    });
    expect(loadConfig({ ...env, HIGHWAY_MAP: "off", OSRM_URL: "http://osrm:5000" }).routing).toMatchObject({
      standIn: false,
    });
    expect(loadConfig({ ...env, OSRM_URL: "http://osrm:5000" }).routing).toMatchObject({ provider: "osrm" });
    expect(() => loadConfig({ ...env, VALHALLA_URL: "http://a:b@valhalla:8002" })).toThrow(/VALHALLA_URL/);
  });

  it("take a key for the hosted openrouteservice, or the address of one's own", () => {
    expect(loadConfig({ ...env, ORS_API_KEY: "abc" }).routing).toEqual({
      provider: "openrouteservice",
      url: "https://api.heigit.org/openrouteservice",
      apiKey: "abc",
      standIn: true,
    });
    expect(loadConfig({ ...env, ORS_URL: "http://ors:8082/ors" }).routing).toMatchObject({
      url: "http://ors:8082/ors",
      apiKey: null,
    });
    expect(() => loadConfig({ ...env, ORS_API_KEY: "a b" })).toThrow(/ORS_API_KEY/);
  });

  it("name one service", () => {
    expect(() => loadConfig({ ...env, VALHALLA_URL: "http://v", OSRM_URL: "http://o" })).toThrow(/OSRM_URL/);
    expect(() => loadConfig({ ...env, OSRM_URL: "http://o", ORS_URL: "http://r" })).toThrow(/ORS_URL/);
    // A key left over from version 2 is no second service.
    expect(loadConfig({ ...env, VALHALLA_URL: "http://v", ORS_API_KEY: "k" }).routing).toMatchObject({
      provider: "valhalla",
      apiKey: null,
    });
  });
});

describe("filling miles in", () => {
  const field = (over: Partial<MilesField>): MilesField => ({
    miles: null,
    source: null,
    known: 100,
    rough: false,
    closed: false,
    ...over,
  });
  const entered = field({ miles: "80.0", source: "entered" });
  const calculated = field({ miles: "80.0", source: "calculated" });

  it("gives an empty number the route's, and keeps a calculated one in step", () => {
    expect(refill(field({}), "auto")).toEqual({ miles: 100 });
    expect(refill(calculated, "auto")).toEqual({ miles: 100 });
    expect(refill(field({ ...calculated, known: null }), "auto")).toEqual({ miles: null });
    expect(refill(field({ ...calculated, known: 80 }), "auto")).toBeUndefined();
  });

  it("never touches a person's number, said to be theirs or from before it was said", () => {
    for (const fills of ["auto", "all", "none"] as const) {
      expect(refill(entered, fills)).toBeUndefined();
      expect(refill(field({ miles: "80.0" }), fills)).toBeUndefined();
      expect(refill(field({ source: "entered" }), fills)).toBeUndefined();
    }
  });

  it("takes the built-in map's only when told to, and drops a number that no longer fits", () => {
    expect(refill(field({ rough: true }), "auto")).toBeUndefined();
    expect(refill(field({ rough: true }), "all")).toEqual({ miles: 100 });
    expect(refill(field({ ...calculated, rough: true }), "auto")).toEqual({ miles: null });
    expect(refill(calculated, "none")).toEqual({ miles: null });
    expect(refill(field({}), "none")).toBeUndefined();
  });

  it("leaves the numbers of a completed trip, but gives it one it lacks", () => {
    expect(refill(field({ ...calculated, closed: true }), "auto")).toBeUndefined();
    expect(refill(field({ ...calculated, closed: true, known: null }), "auto")).toBeUndefined();
    expect(refill(field({ closed: true }), "auto")).toEqual({ miles: 100 });
  });

  it("asks a person only when there is something to decide", () => {
    expect(reviewOf("ready", [calculated])).toBeNull();
    expect(reviewOf("ready", [entered])).toBe("differs");
    expect(reviewOf("ready", [field({ ...entered, closed: true })])).toBeNull();
    expect(reviewOf("ready", [field({ ...entered, rough: true })])).toBeNull();
    expect(reviewOf("ready", [field({ ...entered, miles: "95.0" })])).toBeNull();
    expect(reviewOf("ready", [field({})])).toBe("empty");
    expect(reviewOf("pending", [field({ known: null })])).toBeNull();
    expect(reviewOf("incomplete", [entered, field({ known: null })])).toBe("incomplete");
    expect(reviewOf("incomplete", [field({ ...entered, known: null })])).toBeNull();
  });
});
