import { haversineMiles } from "../ifta/distance.js";
import { BREAK, DAILY_REST, HOUR } from "./rules.js";

// The soonest a truck could reach each of its stops if everything went its way:
// a driver with all their hours, no traffic, no fuel, no time spent at the
// stops. Not a plan (plan.ts is): a stop that is late by this is late whatever
// the driver's hours are, so every doubt here is settled in the trip's favour.
// Pure, like plan.ts.

// The most a plan may be told to drive at (HOS_AVERAGE_SPEED_MPH). No truck
// averages more, stops for fuel and traffic included.
export const BEST_MPH = 75;
const DRIVE_BEFORE_REST = 11 * HOUR;
const DRIVE_BEFORE_BREAK = 8 * HOUR;

type Point = { lat: number; lng: number };

export type Step = {
  at: Point | null;
  // By road from the stop before; null: not known, so the straight line counts,
  // and nothing at all where a place has no coordinates.
  miles: number | null;
  // The truck is not done there before this: its appointment, as booked.
  opens: number | null;
};

// Where the truck was known to be, and when.
export type Start = {
  at: Point | null;
  time: number;
  // By road to the first step; null: as for a step.
  miles: number | null;
  // How far off its place may be.
  offBy?: number;
};

// The least time to drive so long, from fully rested. One driver rests 10 hours
// for each 11 of driving, split in a sleeper berth or not, and stops half an
// hour after 8, which a rest may cover. A team drives on in turns.
export function leastTime(driving: number, rests: boolean): number {
  if (!rests) return driving;
  // A sliver over, from adding up fractions, is not another rest.
  const periods = Math.ceil(driving / DRIVE_BEFORE_REST - 1e-9);
  const resting = Math.max(0, periods - 1) * DAILY_REST;
  return driving + Math.max(resting, driving > DRIVE_BEFORE_BREAK ? BREAK : 0);
}

const straight = (a: Point, b: Point) => haversineMiles(a.lat, a.lng, b.lat, b.lng);

// The soonest arrival at each step, in order. Each start, and each step's
// opening, holds up every step after it; the one that holds it up most counts.
export function soonest(
  starts: readonly Start[],
  steps: readonly Step[],
  options: { rests: boolean },
): number[] {
  const out = steps.map(() => Number.NEGATIVE_INFINITY);
  const from = (start: Start, first: number) => {
    let last = start.at;
    let miles = 0;
    for (let i = first; i < steps.length; i++) {
      const step = steps[i] as Step;
      const road = i === first ? start.miles : step.miles;
      if (road !== null) miles += road;
      else if (last && step.at) {
        miles += Math.max(0, straight(last, step.at) - (i === first ? (start.offBy ?? 0) : 0));
      }
      last = step.at ?? last;
      const at = start.time + leastTime((miles / BEST_MPH) * HOUR, options.rests);
      out[i] = Math.max(out[i] as number, at);
    }
  };
  for (const s of starts) from(s, 0);
  steps.forEach((s, i) => {
    if (s.opens !== null) from({ at: s.at, time: s.opens, miles: steps[i + 1]?.miles ?? null }, i + 1);
  });
  return out;
}
