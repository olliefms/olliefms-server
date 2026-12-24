import { haversineMiles } from "../ifta/distance.js";
import { BREAK, DAILY_REST, HOUR } from "./rules.js";

// The soonest a truck could reach each of its stops if everything went its way:
// a driver with all their hours, the straight line, no traffic, no time spent
// at the stops and none waited for an appointment. Not a plan (plan.ts is): a
// stop late by this is late whatever the driver's hours are, so every doubt
// here is settled in the trip's favour. Pure, like plan.ts.

// The most a plan may be told to drive at (HOS_AVERAGE_SPEED_MPH). No truck
// averages more, stops for fuel included.
const BEST_MPH = 75;
// 11 hours, and the two more that adverse conditions met on the way allow.
const DRIVE_BEFORE_REST = 13 * HOUR;
const DRIVE_BEFORE_BREAK = 8 * HOUR;

type Point = { lat: number; lng: number };

// Where the truck was known to be, and when.
export type Start = {
  at: Point | null;
  time: number;
  // How many miles off its place may be.
  offBy: number;
  // The hours rules of the lower 48 states bind one driver from here on. A
  // team, or drivers in turn, need no rests between them.
  rests: boolean;
};

// The least time to drive so long, from fully rested: 10 hours of rest between
// two such stretches of driving, split in a sleeper berth or not (any two parts
// that pair up make 10 hours, and what is driven around each is one stretch at
// most), and half an hour's stop after 8, which a rest may cover.
export function leastTime(driving: number, rests: boolean): number {
  if (!rests) return driving;
  // A sliver over, from adding up fractions, is not another rest.
  const stretches = Math.ceil(driving / DRIVE_BEFORE_REST - 1e-9);
  const resting = Math.max(0, stretches - 1) * DAILY_REST;
  return driving + Math.max(resting, driving > DRIVE_BEFORE_BREAK ? BREAK : 0);
}

// The soonest arrival at each place, in order. One without coordinates adds
// no miles: the line goes past it.
export function soonest(start: Start, places: ReadonlyArray<Point | null>): number[] {
  let last = start.at;
  let miles = 0;
  return places.map((place) => {
    if (last && place) miles += haversineMiles(last.lat, last.lng, place.lat, place.lng);
    last = place ?? last;
    const least = Math.max(0, miles - start.offBy);
    return start.time + leastTime((least / BEST_MPH) * HOUR, start.rests);
  });
}
