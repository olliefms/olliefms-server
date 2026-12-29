import { midnights } from "../hos/rules.js";
import { formatInZone } from "../loads/time.js";

const DAY = 24 * 60 * 60_000;

export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);

// The moment a day is over where the fleet is: when something due that day is late.
// Many items share a few days, and each asks a calendar three times.
const known = new Map<string, number>();
export function dayOver(day: string, zone: string): Date {
  const key = `${day} ${zone}`;
  const had = known.get(key);
  if (had !== undefined) return new Date(had);
  const noon = Date.parse(`${day}T12:00:00Z`);
  const next = new Date(noon + DAY).toISOString().slice(0, 10);
  const start = midnights(noon, 3, zone).find((at) => formatInZone(new Date(at), zone).startsWith(next));
  const over = start ?? noon + DAY / 2;
  if (known.size >= 5000) known.clear();
  known.set(key, over);
  return new Date(over);
}
