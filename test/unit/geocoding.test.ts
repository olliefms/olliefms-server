import { describe, expect, it } from "vitest";
import { chainGeocoder, simplifyStreet } from "../../src/geocoding/geocoder.js";
import {
  type AddressQuery,
  censusProvider,
  type Fetch,
  GeocoderUnavailable,
  nominatimProvider,
  type Provider,
} from "../../src/geocoding/providers.js";
import { timeZoneAt } from "../../src/geocoding/timezone.js";
import { backoffMs } from "../../src/jobs/queue.js";

const memphis: AddressQuery = {
  line1: "1 Main St",
  city: "Memphis",
  state: "TN",
  postalCode: "38103",
  country: "US",
};

// A fetch that answers with the next response and records each URL asked.
function fakeFetch(...answers: (Response | Error)[]) {
  const urls: URL[] = [];
  const headers: Headers[] = [];
  const fetch: Fetch = async (input, init) => {
    urls.push(new URL(input));
    headers.push(new Headers(init?.headers));
    const next = answers.shift();
    if (!next) throw new Error("no more answers");
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetch, urls, headers };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const censusHit = (x: number, y: number, matchedAddress = "1 MAIN ST, MEMPHIS, TN, 38103") =>
  json({ result: { addressMatches: [{ matchedAddress, coordinates: { x, y } }] } });
const censusMiss = () => json({ result: { addressMatches: [] } });

describe("simplifyStreet", () => {
  it.each([
    ["c/o John Smith, 123 Main St", "123 Main St"],
    ["123 Main St, c/o Acme", "123 Main St"],
    ["1234 US Hwy 30", "1234 US-30"],
    ["1234 U.S. Highway 30 W", "1234 US-30 W"],
    ["500 Industrial Pkwy Ste 100", "500 Industrial Pkwy"],
    ["500 Industrial Pkwy, Suite B", "500 Industrial Pkwy"],
    ["500 Industrial Pkwy #12", "500 Industrial Pkwy"],
    ["500 Industrial Pkwy Dock 7", "500 Industrial Pkwy"],
    ["  417   New Sanford Rd ", "417 New Sanford Rd"],
    ["123 Main St", "123 Main St"],
  ])("%s → %s", (given, want) => {
    expect(simplifyStreet(given)).toBe(want);
  });

  it("keeps a street named like a unit word", () => {
    expect(simplifyStreet("12 Unity Blvd")).toBe("12 Unity Blvd");
  });

  it("is null when nothing is left", () => {
    expect(simplifyStreet("c/o Somebody")).toBeNull();
  });
});

describe("the Census provider", () => {
  const census = (fetch: Fetch) =>
    censusProvider({ baseUrl: "https://census.test/", userAgent: "olliefms-server/test", fetch });

  it("asks with the address in parts and answers the first match", async () => {
    const f = fakeFetch(censusHit(-90.05, 35.15));
    const match = await census(f.fetch).lookup(memphis);
    expect(match).toEqual({
      lat: 35.15,
      lng: -90.05,
      source: "census",
      matchedAddress: "1 MAIN ST, MEMPHIS, TN, 38103",
    });
    const url = f.urls[0] as URL;
    expect(url.origin + url.pathname).toBe("https://census.test/geocoder/locations/address");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      street: "1 Main St",
      city: "Memphis",
      state: "TN",
      zip: "38103",
      benchmark: "Public_AR_Current",
      format: "json",
    });
    expect(f.headers[0]?.get("user-agent")).toBe("olliefms-server/test");
  });

  it("answers null for no match and for an address it refuses (400)", async () => {
    expect(await census(fakeFetch(censusMiss()).fetch).lookup(memphis)).toBeNull();
    expect(await census(fakeFetch(json({ errors: ["bad"] }, 400)).fetch).lookup(memphis)).toBeNull();
  });

  it("is unavailable when down, refusing, or unreadable", async () => {
    for (const answer of [
      new Error("ECONNRESET"),
      json({}, 503),
      json({}, 429),
      new Response("<html>", { status: 200 }),
      json({ result: {} }),
    ]) {
      await expect(census(fakeFetch(answer).fetch).lookup(memphis)).rejects.toBeInstanceOf(
        GeocoderUnavailable,
      );
    }
  });

  it("covers the US and its territories only", () => {
    const p = census(fakeFetch().fetch);
    expect(p.covers(memphis)).toBe(true);
    expect(p.covers({ ...memphis, country: "PR" })).toBe(true);
    expect(p.covers({ ...memphis, country: "CA" })).toBe(false);
  });
});

describe("the Nominatim provider", () => {
  const nominatim = (fetch: Fetch, email: string | null = null) =>
    nominatimProvider({
      baseUrl: "https://osm.test",
      userAgent: "olliefms-server/test",
      email,
      fetch,
      minIntervalMs: 0,
    });

  it("asks a structured search and answers a street-level match", async () => {
    const f = fakeFetch(
      json([{ lat: "34.169", lon: "-83.636", display_name: "Valentine Industrial Pkwy", place_rank: 30 }]),
    );
    const match = await nominatim(f.fetch, "ops@example.com").lookup({ ...memphis, postalCode: null });
    expect(match).toEqual({
      lat: 34.169,
      lng: -83.636,
      source: "nominatim",
      matchedAddress: "Valentine Industrial Pkwy",
    });
    expect(Object.fromEntries((f.urls[0] as URL).searchParams)).toEqual({
      street: "1 Main St",
      city: "Memphis",
      state: "TN",
      countrycodes: "us",
      format: "jsonv2",
      limit: "1",
      email: "ops@example.com",
    });
  });

  it("refuses a match coarser than a street, such as a town centre", async () => {
    const f = fakeFetch(json([{ lat: "35.1", lon: "-90", display_name: "Memphis", place_rank: 16 }]));
    expect(await nominatim(f.fetch).lookup(memphis)).toBeNull();
  });

  it("is unavailable when busy, with the wait it asked for", async () => {
    const err = await nominatim(fakeFetch(json({}, 429, { "retry-after": "120" })).fetch)
      .lookup(memphis)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GeocoderUnavailable);
    expect((err as GeocoderUnavailable).retryAfterMs).toBe(120_000);
  });

  it("keeps a second between requests", async () => {
    const waits: number[] = [];
    const p = nominatimProvider({
      baseUrl: "https://osm.test",
      userAgent: "t",
      fetch: fakeFetch(json([]), json([])).fetch,
      minIntervalMs: 1_000,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    await p.lookup(memphis);
    await p.lookup(memphis);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(900);
  });
});

describe("the geocoder chain", () => {
  const provider = (
    source: "census" | "nominatim",
    answer: (q: AddressQuery) => Promise<{ lat: number; lng: number } | null>,
    covers = () => true,
  ): Provider & { asked: AddressQuery[] } => {
    const asked: AddressQuery[] = [];
    return {
      source,
      covers,
      asked,
      async lookup(q) {
        asked.push(q);
        const hit = await answer(q);
        return hit ? { ...hit, source, matchedAddress: "m" } : null;
      },
    };
  };
  const down = (source: "census" | "nominatim") => async () => {
    throw new GeocoderUnavailable(source, "down");
  };

  it("takes Census's match without asking Nominatim", async () => {
    const census = provider("census", async () => ({ lat: 1, lng: 2 }));
    const osm = provider("nominatim", async () => ({ lat: 3, lng: 4 }));
    expect(await chainGeocoder([census, osm]).geocode(memphis)).toMatchObject({ source: "census", lat: 1 });
    expect(osm.asked).toHaveLength(0);
  });

  it("falls back to Nominatim when Census misses", async () => {
    const census = provider("census", async () => null);
    const osm = provider("nominatim", async () => ({ lat: 3, lng: 4 }));
    expect(await chainGeocoder([census, osm]).geocode(memphis)).toMatchObject({ source: "nominatim" });
  });

  it("skips a provider that does not cover the country", async () => {
    const census = provider(
      "census",
      async () => ({ lat: 1, lng: 2 }),
      () => false,
    );
    const osm = provider("nominatim", async () => ({ lat: 3, lng: 4 }));
    expect(await chainGeocoder([census, osm]).geocode({ ...memphis, country: "CA" })).toMatchObject({
      source: "nominatim",
    });
    expect(census.asked).toHaveLength(0);
  });

  it("tries line 1 simplified after every provider missed it as given", async () => {
    const census = provider("census", async (q) => (q.line1 === "1 Main St" ? { lat: 1, lng: 2 } : null));
    const osm = provider("nominatim", async () => null);
    const match = await chainGeocoder([census, osm]).geocode({ ...memphis, line1: "1 Main St Ste 200" });
    expect(match).toMatchObject({ source: "census" });
    expect(census.asked.map((q) => q.line1)).toEqual(["1 Main St Ste 200", "1 Main St"]);
  });

  it("answers no match only when every provider answered", async () => {
    const none = chainGeocoder([
      provider("census", async () => null),
      provider("nominatim", async () => null),
    ]);
    expect(await none.geocode(memphis)).toBeNull();
    const halfDown = chainGeocoder([
      provider("census", down("census")),
      provider("nominatim", async () => null),
    ]);
    await expect(halfDown.geocode(memphis)).rejects.toBeInstanceOf(GeocoderUnavailable);
  });

  it("takes a match even when another provider was down", async () => {
    const g = chainGeocoder([
      provider("census", down("census")),
      provider("nominatim", async () => ({ lat: 3, lng: 4 })),
    ]);
    expect(await g.geocode(memphis)).toMatchObject({ source: "nominatim" });
  });
});

describe("timeZoneAt", () => {
  it.each([
    [35.1495, -90.049, "America/Chicago"],
    [33.4484, -112.074, "America/Phoenix"],
    [40.7128, -74.006, "America/New_York"],
    [43.6532, -79.3832, "America/Toronto"],
  ])("%f,%f is %s", (lat, lng, zone) => {
    expect(timeZoneAt(lat, lng)).toBe(zone);
  });

  it("is null for a point it cannot place", () => {
    expect(timeZoneAt(91, 0)).toBeNull();
  });
});

describe("backoffMs", () => {
  const backoff = { baseMs: 30_000, capMs: 3_600_000 };
  it("doubles from the base and stops at the cap", () => {
    const mid = () => 0.5;
    expect(backoffMs(1, backoff, mid)).toBe(30_000);
    expect(backoffMs(2, backoff, mid)).toBe(60_000);
    expect(backoffMs(4, backoff, mid)).toBe(240_000);
    expect(backoffMs(20, backoff, mid)).toBe(3_600_000);
  });
  it("jitters by a fifth either way", () => {
    expect(backoffMs(1, backoff, () => 0)).toBe(24_000);
    expect(backoffMs(1, backoff, () => 1)).toBe(36_000);
  });
});
