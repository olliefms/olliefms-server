import { jurisdictionAt, US_STATES } from "../ifta/jurisdictions.js";
import { PLACES } from "./places.data.js";

// The town a point is near ("Jackson, TN"), from public domain data bundled
// with the server (scripts/build-places.ts): no network. Towns of a thousand
// people and up in the United States and its territories, and the larger ones
// in Canada and Mexico.

// Farther than this from a town's edge, a point is not "near" it.
export const NEAR_KM = 80;

const KM_PER_DEGREE = 111.195;

type Country = "US" | "CA" | "MX";
type Place = {
  label: string;
  country: Country;
  lat: number;
  lng: number;
  radiusKm: number;
  // How far a name carries: 1 for a town of a thousand, 4 for a city of a
  // million, so a city is named rather than a hamlet a little closer.
  weight: number;
};

const TERRITORIES = new Set(["AS", "GU", "MP", "PR", "VI"]);
// Mexico's states have three letters, Canada's provinces two.
const countryOf = (code: string): Country =>
  US_STATES.has(code) || TERRITORIES.has(code) ? "US" : code.length === 3 ? "MX" : "CA";

let places: Place[] | undefined;

function load(): Place[] {
  if (places) return places;
  places = [];
  for (const line of PLACES.split("\n")) {
    const colon = line.indexOf(":");
    const code = line.slice(0, colon);
    const country = countryOf(code);
    for (const entry of line.slice(colon + 1).split(";")) {
      const [name, lat, lng, radius, hundreds] = entry.split(",") as [string, string, string, string, string];
      places.push({
        label: `${name}, ${code}`,
        country,
        lat: Number(lat) / 100,
        lng: Number(lng) / 100,
        // At least 1 km: the data's own rounding.
        radiusKm: Math.max(Number(radius) / 10, 1),
        weight: Math.max(Math.log10(Number(hundreds)), 1),
      });
    }
  }
  return places;
}

// A town the point lies in (as a circle of the town's area), the one it is
// deepest in when several overlap; else the nearest by distance from the
// edge, larger towns reaching farther. Never a town across the border from
// the point. Null when none is within NEAR_KM.
export function placeNear(lat: number, lng: number): string | null {
  const here = jurisdictionAt(lat, lng);
  const country = here && countryOf(here);
  const perLng = KM_PER_DEGREE * Math.cos((lat * Math.PI) / 180);
  let best: Place | undefined;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const p of load()) {
    if (country && p.country !== country) continue;
    const y = (p.lat - lat) * KM_PER_DEGREE;
    if (Math.abs(y) > NEAR_KM + p.radiusKm) continue;
    const km = Math.hypot(y, (p.lng - lng) * perLng);
    if (km > NEAR_KM + p.radiusKm) continue;
    // Inside scores below zero, outside from zero up.
    const score = km < p.radiusKm ? km / p.radiusKm - 1 : (km - p.radiusKm) / p.weight;
    if (score < bestScore) {
      best = p;
      bestScore = score;
    }
  }
  return best?.label ?? null;
}
