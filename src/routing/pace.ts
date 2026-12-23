// How long a truck takes over a road, by how much of it is left: the last miles,
// off the highway, take longer than the rest, so a share of the whole time would
// say too little near the stop. Pure: no database, no network.
//
// Driving time only: no breaks, rests or stops, and no traffic.

// [miles left, seconds left], from the stop back to the start: [0, 0] first, the
// whole road last. Empty when the service gave no time that can be used.
export type Pace = Array<[number, number]>;
export type Step = { miles: number; seconds: number };

// What a loaded truck does on an open freeway, in km/h (60 mph): a service's time
// is held to it, and one with lower limits is raised to it.
export const OPEN_ROAD_KMH = 97;

// The miles left at which the time is kept: every quarter more, from half a mile.
const RUNGS = Array.from({ length: 48 }, (_, i) => 0.5 * 1.25 ** i);
// An average faster than this is garbled, but for a road so short that its time
// is rounded away.
const MAX_MPH = 90;

// What a truck does on streets no service was asked about.
export const STREETS_MPH = 20;

export const kmhOf = ({ miles, seconds }: Step) => (seconds > 0 ? (miles * 1.609344 * 3_600) / seconds : 0);

// The steps of a service's answer, each read by read. The time is an extra: one
// left out or garbled is none, and never costs the route.
export function stepsOf(answer: unknown, read: (step: Record<string, unknown>) => Step): Step[] {
  if (!Array.isArray(answer) || !answer.every((s) => typeof s === "object" && s !== null)) return [];
  return answer.map(read);
}

const kept = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

// From the steps of a road, in driving order.
export function paceOf(steps: readonly Step[]): Pace {
  const sound = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (!steps.length || !steps.every((s) => sound(s.miles) && sound(s.seconds))) return [];
  const out: Pace = [[0, 0]];
  let rung = 0;
  let [miles, seconds] = [0, 0];
  for (const s of [...steps].reverse()) {
    for (; (RUNGS[rung] ?? Number.POSITIVE_INFINITY) < miles + s.miles; rung++) {
      const at = RUNGS[rung] as number;
      out.push([kept(at, 2), kept(seconds + (s.seconds * (at - miles)) / s.miles, 0)]);
    }
    miles += s.miles;
    seconds += s.seconds;
  }
  if (miles > 1 && miles > (seconds / 3_600) * MAX_MPH) return [];
  if (miles > 0) out.push([kept(miles, 2), kept(seconds, 0)]);
  return out;
}

// The seconds left with so many miles to go of a road so many miles long; null
// when its time is not known.
export function secondsLeft(pace: Pace | null | undefined, left: number, whole: number): number | null {
  const last = pace?.at(-1);
  if (!pace || !last || last[0] <= 0 || whole <= 0) return null;
  // The steps may add up to a little more or less than the road.
  const at = (left / whole) * last[0];
  // Farther than the road is long, off to the side of its start.
  if (at >= last[0]) return (last[1] * at) / last[0];
  const i = pace.findIndex(([miles]) => miles > at);
  const [m0, s0] = pace[i - 1] as [number, number];
  const [m1, s1] = pace[i] as [number, number];
  return s0 + ((s1 - s0) * (at - m0)) / (m1 - m0);
}
