import { placeNear } from "../geocoding/places.js";
import { jurisdictionAt } from "../ifta/jurisdictions.js";

// v2 kept an address as one line of text. v3 keeps it in parts.

const STATES: Record<string, string> = {
  alabama: "AL",
  alaska: "AK",
  arizona: "AZ",
  arkansas: "AR",
  california: "CA",
  colorado: "CO",
  connecticut: "CT",
  delaware: "DE",
  "district of columbia": "DC",
  florida: "FL",
  georgia: "GA",
  hawaii: "HI",
  idaho: "ID",
  illinois: "IL",
  indiana: "IN",
  iowa: "IA",
  kansas: "KS",
  kentucky: "KY",
  louisiana: "LA",
  maine: "ME",
  maryland: "MD",
  massachusetts: "MA",
  michigan: "MI",
  minnesota: "MN",
  mississippi: "MS",
  missouri: "MO",
  montana: "MT",
  nebraska: "NE",
  nevada: "NV",
  "new hampshire": "NH",
  "new jersey": "NJ",
  "new mexico": "NM",
  "new york": "NY",
  "north carolina": "NC",
  "north dakota": "ND",
  ohio: "OH",
  oklahoma: "OK",
  oregon: "OR",
  pennsylvania: "PA",
  "rhode island": "RI",
  "south carolina": "SC",
  "south dakota": "SD",
  tennessee: "TN",
  texas: "TX",
  utah: "UT",
  vermont: "VT",
  virginia: "VA",
  washington: "WA",
  "west virginia": "WV",
  wisconsin: "WI",
  wyoming: "WY",
};
const PROVINCES: Record<string, string> = {
  alberta: "AB",
  "british columbia": "BC",
  manitoba: "MB",
  "new brunswick": "NB",
  "newfoundland and labrador": "NL",
  "nova scotia": "NS",
  "northwest territories": "NT",
  nunavut: "NU",
  ontario: "ON",
  "prince edward island": "PE",
  quebec: "QC",
  québec: "QC",
  saskatchewan: "SK",
  yukon: "YT",
};
const US = new Set(Object.values(STATES));
const CA = new Set(Object.values(PROVINCES));
const ZIP = /\b(\d{5}(?:-\d{4})?)$/;
const CA_POSTAL = /\b([A-Z]\d[A-Z] ?\d[A-Z]\d)$/i;
const COUNTRY = /^(usa|u\.s\.a\.|us|united states(?: of america)?|canada)$/i;

export type Address = {
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  postalCode: string | null;
  country: string;
};

const codeOf = (text: string): string | null => {
  const up = text.toUpperCase();
  if (US.has(up) || CA.has(up)) return up;
  const low = text.toLowerCase();
  return STATES[low] ?? PROVINCES[low] ?? null;
};

// The parts of a one-line address with its street, town and state told apart
// by commas (or a newline), or null when they cannot be: a wrong guess would
// be worse than asking.
export function parseAddress(text: string | null): Address | null {
  if (!text) return null;
  const parts = text
    .split(/[,\n]/)
    .map((p) => p.trim().replace(/\s+/g, " "))
    .filter((p) => p !== "");
  if (parts.length && COUNTRY.test(parts.at(-1) as string)) parts.pop();
  let tail = parts.pop();
  if (!tail) return null;
  let postalCode: string | null = null;
  const zip = ZIP.exec(tail) ?? CA_POSTAL.exec(tail);
  if (zip) {
    postalCode = (zip[1] as string).toUpperCase();
    tail = tail.slice(0, zip.index).trim() || parts.pop();
  }
  if (!tail) return null;
  let state = codeOf(tail);
  if (!state) {
    // "Dallas TX" with no comma between.
    const m = /^(.+?) ([A-Za-z]{2})$/.exec(tail);
    state = m ? codeOf(m[2] as string) : null;
    if (!state || !m) return null;
    parts.push(m[1] as string);
  }
  // Nominatim names the county between the town and the state.
  while (parts.length > 2 && /\b(county|parish|borough)$/i.test(parts.at(-1) as string)) parts.pop();
  const city = parts.pop();
  if (!city || parts.length === 0 || /^\d+$/.test(city)) return null;
  // Nominatim gives the house number its own part: "1200, Main Street".
  if (parts.length > 1 && /^\d+[A-Za-z]?$/.test(parts[0] as string))
    parts.splice(0, 2, `${parts[0]} ${parts[1]}`);
  return {
    line1: parts[0] as string,
    line2: parts.slice(1).join(", ") || null,
    city,
    state,
    postalCode,
    country: CA.has(state) ? "CA" : "US",
  };
}

// The town and state a point lies in, for an address that names none.
export function addressAt(text: string | null, lat: number | null, lng: number | null): Address | null {
  if (lat === null || lng === null) return null;
  const state = jurisdictionAt(lat, lng);
  if (!state) return null;
  const near = placeNear(lat, lng);
  return {
    line1: text ?? "Unknown",
    line2: null,
    city: near?.replace(/, [A-Z]{2}$/, "") ?? "Unknown",
    state,
    postalCode: null,
    country: CA.has(state) ? "CA" : "US",
  };
}
