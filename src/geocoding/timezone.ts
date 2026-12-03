import tzLookup from "@photostructure/tz-lookup";

// The IANA time zone at a point, from boundary data bundled with the package
// (no network). Near a border it can be wrong by a few kilometres, so a time
// zone set by hand always wins over this one. Null for a point it cannot place.
export function timeZoneAt(lat: number, lng: number): string | null {
  try {
    return tzLookup(lat, lng);
  } catch {
    return null;
  }
}
