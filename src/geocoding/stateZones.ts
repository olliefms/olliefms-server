// The one IANA time zone of a US state, district or territory, for a facility
// that has no coordinates yet (review D7). Only places that lie wholly in one
// zone are listed: a load stop copies its facility's zone when it is written
// and keeps it, so a guess in a split state could put appointments an hour off.
// Left out as split: AK, AZ (the Navajo Nation keeps daylight time), FL, ID,
// IN, KS, KY, MI, NE, NV, ND, OR, SD, TN, TX. Other countries are not listed.
const US_STATE_ZONES: Readonly<Record<string, string>> = {
  AL: "America/Chicago",
  AR: "America/Chicago",
  CA: "America/Los_Angeles",
  CO: "America/Denver",
  CT: "America/New_York",
  DC: "America/New_York",
  DE: "America/New_York",
  GA: "America/New_York",
  HI: "Pacific/Honolulu",
  IA: "America/Chicago",
  IL: "America/Chicago",
  LA: "America/Chicago",
  MA: "America/New_York",
  MD: "America/New_York",
  ME: "America/New_York",
  MN: "America/Chicago",
  MO: "America/Chicago",
  MS: "America/Chicago",
  MT: "America/Denver",
  NC: "America/New_York",
  NH: "America/New_York",
  NJ: "America/New_York",
  NM: "America/Denver",
  NY: "America/New_York",
  OH: "America/New_York",
  OK: "America/Chicago",
  PA: "America/New_York",
  RI: "America/New_York",
  SC: "America/New_York",
  UT: "America/Denver",
  VA: "America/New_York",
  VT: "America/New_York",
  WA: "America/Los_Angeles",
  WI: "America/Chicago",
  WV: "America/New_York",
  WY: "America/Denver",
  // Territories, written as a state of the US or as their own country code.
  AS: "Pacific/Pago_Pago",
  GU: "Pacific/Guam",
  MP: "Pacific/Saipan",
  PR: "America/Puerto_Rico",
  VI: "America/St_Thomas",
};

const TERRITORIES = new Set(["AS", "GU", "MP", "PR", "VI"]);

// The zone for an address's state, or null when the state is split, unknown,
// or outside the US.
export function stateTimeZone(country: string, state: string): string | null {
  const c = country.toUpperCase();
  if (TERRITORIES.has(c)) return US_STATE_ZONES[c] ?? null;
  if (c !== "US") return null;
  return US_STATE_ZONES[state.trim().toUpperCase()] ?? null;
}
