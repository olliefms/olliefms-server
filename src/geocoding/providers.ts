import { noteUsage } from "../usage/meter.js";

// The services that turn an address into coordinates. Each answers a match, no
// match, or throws GeocoderUnavailable when it could not answer at all (down,
// slow, refusing, or answering something unreadable). Only an answer counts:
// "no match" from a provider that was down is not a no match.

export type AddressQuery = {
  line1: string;
  city: string;
  state: string;
  postalCode: string | null;
  // ISO 3166-1 alpha-2, uppercase.
  country: string;
};

export type GeocodeSource = "census" | "nominatim";

export type GeocodeMatch = {
  lat: number;
  lng: number;
  source: GeocodeSource;
  // The address as the provider matched it.
  matchedAddress: string;
};

export type Provider = {
  source: GeocodeSource;
  // False when the provider cannot answer for this address at all (Census only
  // knows the US and its territories): it is skipped, not asked.
  covers(q: AddressQuery): boolean;
  lookup(q: AddressQuery): Promise<GeocodeMatch | null>;
};

export class GeocoderUnavailable extends Error {
  constructor(
    public readonly source: GeocodeSource,
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(`${source}: ${message}`);
  }
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 10_000;

const inRange = (lat: number, lng: number) =>
  Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

// Retry-After in seconds or as a date; undefined when absent or unreadable.
function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

async function getJson(source: GeocodeSource, fetch: Fetch, url: URL, headers: Record<string, string>) {
  noteUsage("address_lookups");
  let res: Response;
  try {
    res = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new GeocoderUnavailable(source, err instanceof Error ? err.message : "request failed");
  }
  if (res.status === 429 || res.status >= 500) {
    throw new GeocoderUnavailable(source, `HTTP ${res.status}`, retryAfterMs(res));
  }
  // Census answers 400 for an address it cannot parse: that is its answer.
  if (res.status === 400 || res.status === 404) return null;
  if (!res.ok) throw new GeocoderUnavailable(source, `HTTP ${res.status}`);
  try {
    return (await res.json()) as unknown;
  } catch {
    throw new GeocoderUnavailable(source, "an unreadable answer");
  }
}

// The US Census Bureau geocoder: free, no key, US addresses only, matched
// against its own address ranges. Asked with the address in parts, which it
// matches more reliably than one line. It misses many newer and industrial
// addresses, so Nominatim follows it.
const CENSUS_COUNTRIES = new Set(["US", "PR", "GU", "VI", "AS", "MP"]);

export function censusProvider(opts: { baseUrl: string; userAgent: string; fetch?: Fetch }): Provider {
  const fetch = opts.fetch ?? globalThis.fetch;
  return {
    source: "census",
    covers: (q) => CENSUS_COUNTRIES.has(q.country),
    async lookup(q) {
      const url = new URL(`${opts.baseUrl.replace(/\/+$/, "")}/geocoder/locations/address`);
      url.searchParams.set("street", q.line1);
      url.searchParams.set("city", q.city);
      url.searchParams.set("state", q.state);
      if (q.postalCode) url.searchParams.set("zip", q.postalCode);
      url.searchParams.set("benchmark", "Public_AR_Current");
      url.searchParams.set("format", "json");
      const body = await getJson("census", fetch, url, { "user-agent": opts.userAgent });
      if (body === null) return null;
      const matches = (body as { result?: { addressMatches?: unknown } }).result?.addressMatches;
      if (!Array.isArray(matches)) throw new GeocoderUnavailable("census", "an unreadable answer");
      const m = matches[0] as
        | { matchedAddress?: unknown; coordinates?: { x?: unknown; y?: unknown } }
        | undefined;
      if (!m) return null;
      const lng = Number(m.coordinates?.x);
      const lat = Number(m.coordinates?.y);
      if (!inRange(lat, lng)) return null;
      return {
        lat,
        lng,
        source: "census",
        matchedAddress: typeof m.matchedAddress === "string" ? m.matchedAddress : "",
      };
    },
  };
}

// OpenStreetMap's Nominatim. The public instance allows one request a second
// and asks for a User-Agent that names the application, and an email to reach
// its operator when there is one (GEOCODING_CONTACT); NOMINATIM_URL points at
// another instance. Asked with the address in parts.
//
// Only a match at street level or finer counts (place_rank 26 and up). Below
// that Nominatim answers with a postcode, town or county centre, which would
// put the facility somewhere it is not.
const MIN_PLACE_RANK = 26;

export function nominatimProvider(opts: {
  baseUrl: string;
  userAgent: string;
  email?: string | null;
  fetch?: Fetch;
  minIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Provider {
  const fetch = opts.fetch ?? globalThis.fetch;
  const minIntervalMs = opts.minIntervalMs ?? 1_100;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last = 0;
  return {
    source: "nominatim",
    covers: () => true,
    async lookup(q) {
      const wait = last + minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      const url = new URL(`${opts.baseUrl.replace(/\/+$/, "")}/search`);
      url.searchParams.set("street", q.line1);
      url.searchParams.set("city", q.city);
      url.searchParams.set("state", q.state);
      if (q.postalCode) url.searchParams.set("postalcode", q.postalCode);
      url.searchParams.set("countrycodes", q.country.toLowerCase());
      url.searchParams.set("format", "jsonv2");
      url.searchParams.set("limit", "1");
      if (opts.email) url.searchParams.set("email", opts.email);
      const body = await getJson("nominatim", fetch, url, { "user-agent": opts.userAgent });
      if (body === null) return null;
      if (!Array.isArray(body)) throw new GeocoderUnavailable("nominatim", "an unreadable answer");
      const m = body[0] as
        | { lat?: unknown; lon?: unknown; display_name?: unknown; place_rank?: unknown }
        | undefined;
      if (!m) return null;
      if (typeof m.place_rank === "number" && m.place_rank < MIN_PLACE_RANK) return null;
      const lat = Number(m.lat);
      const lng = Number(m.lon);
      if (!inRange(lat, lng)) return null;
      return {
        lat,
        lng,
        source: "nominatim",
        matchedAddress: typeof m.display_name === "string" ? m.display_name : "",
      };
    },
  };
}
