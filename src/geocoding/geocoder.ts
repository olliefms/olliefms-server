import {
  type AddressQuery,
  censusProvider,
  type Fetch,
  type GeocodeMatch,
  GeocoderUnavailable,
  nominatimProvider,
  type Provider,
} from "./providers.js";

export type { AddressQuery, GeocodeMatch, GeocodeSource } from "./providers.js";
export { GeocoderUnavailable } from "./providers.js";

// A match, or null when every provider that covers the address answered and
// none matched it. Throws GeocoderUnavailable when there was no match and a
// provider could not answer: the answer is not known yet, so try again later.
export type Geocoder = { geocode(q: AddressQuery): Promise<GeocodeMatch | null> };

// Asks each provider in turn, first with line 1 as given and then, if nothing
// matched and simplifying changes it, with line 1 simplified. The first match
// wins. Line 2 (a suite, a dock, a building) is never sent: geocoders match a
// street address, and extra parts make them miss.
export function chainGeocoder(providers: Provider[]): Geocoder {
  return {
    async geocode(q) {
      let unavailable: GeocoderUnavailable | undefined;
      const simpler = simplifyStreet(q.line1);
      const variants = simpler && simpler !== q.line1 ? [q, { ...q, line1: simpler }] : [q];
      for (const variant of variants) {
        for (const provider of providers) {
          if (!provider.covers(variant)) continue;
          try {
            const match = await provider.lookup(variant);
            if (match) return match;
          } catch (err) {
            if (!(err instanceof GeocoderUnavailable)) throw err;
            unavailable = err;
          }
        }
      }
      if (unavailable) throw unavailable;
      return null;
    },
  };
}

// Line 1 with what geocoders trip on taken out: a care-of part, a suite or unit
// number, and "US Hwy 30" spelled as the "US-30" both providers know. Null when
// nothing is left.
export function simplifyStreet(line1: string): string | null {
  let s = line1;
  // "c/o Someone, 12 Main St" or "12 Main St, c/o Someone".
  s = s.replace(/(^|,)\s*c\/o\b[^,]*/gi, "$1");
  // "Ste 100", "Suite B", "Unit 4", "#12", "Bldg 3", "Dock 7", at the end or before a comma.
  s = s.replace(/[\s,]+(?:ste|suite|unit|bldg|building|dock|door|#)\.?\s*#?\s*[\w-]+(?=\s*(?:,|$))/gi, "");
  s = s.replace(/\bU\.?S\.?\s+(?:hwy|highway)\s+(\d+)/gi, "US-$1");
  s = s
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .join(", ")
    .replace(/\s+/g, " ")
    .trim();
  return s === "" ? null : s;
}

export type GeocodingSettings = {
  censusUrl: string;
  nominatimUrl: string;
  contact: string | null;
};

// Census first, Nominatim when Census does not match or does not cover the
// country.
export function defaultGeocoder(settings: GeocodingSettings, version: string, fetch?: Fetch): Geocoder {
  const userAgent = `olliefms-server/${version}${settings.contact ? ` (${settings.contact})` : ""}`;
  return chainGeocoder([
    censusProvider({ baseUrl: settings.censusUrl, userAgent, ...(fetch ? { fetch } : {}) }),
    nominatimProvider({
      baseUrl: settings.nominatimUrl,
      userAgent,
      email: settings.contact,
      ...(fetch ? { fetch } : {}),
    }),
  ]);
}
