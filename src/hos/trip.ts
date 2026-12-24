import { and, desc, eq, gte, inArray, lte, or, type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { facility, position, SERVICE_STOP_KINDS, trip, truck } from "../db/schema/index.js";
import { currentTruckOf } from "../drivers/store.js";
import {
  dayAndTime,
  facilityIssues,
  firstOpening,
  type HoursService,
  hoursServiceOf,
  type Opening,
  openingAt,
  openings,
  type Site,
  servedFrom,
} from "../facilities/hours.js";
import { centreOf } from "../facilities/polygon.js";
import { fleetZone } from "../fleet/common.js";
import { facilityUnavailable, hoursPlan, Problem, tripState } from "../http/problems.js";
import { haversineMiles } from "../ifta/distance.js";
import { type Fence, fenceOf, insideFence } from "../positions/geofence.js";
import { endsOnTrip, latestOnTrip, latestTruckPositions } from "../positions/store.js";
import type { RoutedLeg } from "../routing/legs.js";
import { alongLeg } from "../routing/route.js";
import { METERS_PER_MILE } from "../routing/router.js";
import { routesOf } from "../routing/store.js";
import { type Tunables, tenantTunables } from "../tenancy/settings.js";
import { findTrip, findTrips, type TripRecord } from "../trips/store.js";
import { leaveBy, type PlanInput, type PlanResult, type PlanStop, PlanTooLong, plan } from "./plan.js";
import {
  Clocks,
  CYCLES,
  DAILY_REST,
  HOUR,
  MINUTE,
  project,
  SPLIT_BERTH,
  SPLIT_PART,
  type Statement,
} from "./rules.js";
import { type DriverHours, hoursNow, MAX_PLAN, planDays } from "./store.js";

// Plans a trip against its drivers' hours: turns the trip, where its truck is
// and what its drivers have left into what src/hos/plan.ts runs. Only reads;
// a plan is worked out each time it is asked for and never stored (HS12).

// Roads are longer than the straight line between two places by about this.
const ROAD_FACTOR = 1.2;
// How old a truck's last position may be to say how far along a leg it is,
// and to say where a trip not yet under way will start from.
const MOVING_FRESH = 2 * HOUR;
const START_FRESH = 24 * HOUR;
const MAX_EARLIER_TRIPS = 5;
// Miles a truck goes before its drivers' rest is doubted.
const MOVED = 5;
// What shows a truck to be on its way: farther than across a yard, or at speed.
const SET_OFF_MILES = 1;
const SET_OFF_MPH = 10;
// A stop that is not freight work: fuel, a terminal, maintenance.
const OTHER_STOP = 30 * MINUTE;
// Past stops at a facility needed before their usual time there is used.
const LEARNED_FROM = 3;
// And how many of its latest are looked at.
const LEARNED_AT_MOST = 200;
// The lower 48 states, whose federal rules these are.
export const FEDERAL: ReadonlySet<string> = new Set(
  (
    "AL AZ AR CA CO CT DE DC FL GA ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND " +
    "OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY"
  ).split(" "),
);

export const PLAN_WARNINGS = [
  "no_driver",
  "no_hours",
  "rest_estimated",
  "hours_aged",
  "miles_unknown",
  "miles_estimated",
  "progress_estimated",
  "unscheduled",
  "outside_rules",
  "busy_elsewhere",
  "earlier_trip_unplanned",
  "truck_moved",
  "closed_on_arrival",
  "outside_hours",
  "closes_before_done",
  "rebook",
  "no_sleeper_berth",
  "split_unfinished",
] as const;
// about: the other trip it speaks of, which not every caller may know of
// (src/policy/hos.ts presentWarning).
export type PlanWarning = { code: (typeof PLAN_WARNINGS)[number]; message: string; about?: TripRecord };
// What leaves a plan guessing too much to say on time.
const UNSURE: ReadonlySet<PlanWarning["code"]> = new Set([
  "no_driver",
  "no_hours",
  "rest_estimated",
  "miles_unknown",
  "progress_estimated",
  "unscheduled",
  "busy_elsewhere",
  "earlier_trip_unplanned",
  "truck_moved",
] as const);
export const PLAN_VERDICTS = ["on_time", "late", "unknown"] as const;
export type PlanVerdict = (typeof PLAN_VERDICTS)[number];

export type Member = {
  driver: { id: string; name: string } | null;
  hours: DriverHours | null;
  clocks: Clocks;
  // Nothing usable was entered: the driver is taken to be fully rested.
  assumed: boolean;
};

// A split sleeper berth that makes every appointment of a plan that is late
// without one. rests: those shorter than 10 hours it rests on, off duty.
export type SplitSuggestion = {
  verdict: PlanVerdict;
  finishAt: number;
  rests: Array<{ from: number; to: number; berth: boolean }>;
  // What must still follow it for its driving to stand, by place in the crew.
  owes: Array<{ driver: number; length: number; berth: boolean }>;
};

export type Planned = {
  now: number;
  zone: string;
  crew: Member[];
  mph: number;
  // Trips finished first, each planned with its own drivers.
  after: Array<{ trip: TripRecord; finishAt: number }>;
  result: PlanResult;
  leave: PlanResult | null;
  verdict: PlanVerdict;
  // Planned with rests in the berth that may be split.
  split: boolean;
  suggestion: SplitSuggestion | null;
  warnings: PlanWarning[];
};

type Point = { lat: number; lng: number };
type Coords = Map<string, Point>;
type Truck = Point & { at: number };

const REASON = {
  none: "no hours have been entered",
  too_old: "the hours entered are too old to use",
  moved_since: "a trip stop was reached since the hours were entered",
  may_have_rested:
    "the truck was parked, or not seen, for 10 hours or more, and nobody said whether the driver was off duty",
} as const;

// The moment up to which a driver's hours tell what they did: the entry, or the
// last time their truck was seen when that carried them on.
const knownAt = (m: Member, now: number) =>
  m.hours?.estimate?.seenAt ?? m.hours?.statement?.asOf.getTime() ?? now;

// The drivers' clocks now, a rested driver standing in where hours are missing.
export function memberFrom(
  h: DriverHours,
  cycle: Tunables["hosCycle"],
  now: number,
  warn: (w: PlanWarning) => void,
): Member {
  const p = h.projection;
  if (!p.usable) {
    warn({ code: "no_hours", message: `${h.driver.name}: ${REASON[p.reason]}; planned as fully rested` });
    return { driver: h.driver, hours: h, clocks: rested(cycle, h.days, now), assumed: true };
  }
  const parked = h.estimate?.rests.at(-1);
  if (parked) {
    warn({
      code: "rest_estimated",
      message:
        `${h.driver.name}: the truck was parked from ${dayAndTime(parked.from, h.zone)} to ` +
        `${dayAndTime(parked.to, h.zone)}, counted as a rest nobody has confirmed`,
    });
  }
  if (p.assumedWorkedSince !== null && now - p.assumedWorkedSince > HOUR) {
    const hours = Math.round((now - p.assumedWorkedSince) / HOUR);
    warn({
      code: "hours_aged",
      message: `${h.driver.name}: last known on duty ${hours} h ago; counted as driving ever since`,
    });
  }
  return { driver: h.driver, hours: h, clocks: p.clocks, assumed: false };
}

// Since when everyone on a trip has been at rest, as entered; null when
// someone is on duty or not known.
function stoppedSince(crew: Member[]): number | null {
  if (!crew.length || crew.some((m) => m.assumed || m.clocks.restSince === null)) return null;
  return Math.max(...crew.map((m) => m.clocks.restSince as number));
}

// Whether a truck has gone more than a few miles since its drivers said they
// were at rest.
async function movedSince(db: Pick<Tx, "select">, truckId: string, at: Date, truck: Truck) {
  const [then] = await db
    .select({ lat: position.lat, lng: position.lng })
    .from(position)
    .where(
      and(
        eq(position.truckId, truckId),
        lte(position.recordedAt, at),
        gte(position.recordedAt, new Date(at.getTime() - START_FRESH)),
      ),
    )
    .orderBy(desc(position.recordedAt))
    .limit(1);
  return (
    !!then && truck.at > at.getTime() && haversineMiles(then.lat, then.lng, truck.lat, truck.lng) > MOVED
  );
}

// Whether the positions of a trip's own truck since a moment show it on its
// way, and so inspected: the last at speed, or away from the first by more
// than either may be off.
async function setOff(db: Pick<Tx, "select">, row: TripRecord, since: number) {
  const ends = await endsOnTrip(db, row, new Date(since));
  if (!ends) return false;
  const { first, last } = ends;
  const off = ((first.accuracyMeters ?? 0) + (last.accuracyMeters ?? 0)) / METERS_PER_MILE;
  return (
    (last.speedMph ?? 0) >= SET_OFF_MPH ||
    haversineMiles(first.lat, first.lng, last.lat, last.lng) - off > SET_OFF_MILES
  );
}

// Hours given with the request itself rather than on file.
function givenMember(
  given: Statement,
  cycle: Tunables["hosCycle"],
  days: readonly number[],
  now: number,
): Member {
  const p = project(given, null, now, CYCLES[cycle], days);
  if (!p.usable) throw hoursPlan("The hours given are too old to plan from");
  return { driver: null, hours: null, clocks: p.clocks, assumed: false };
}

function rested(cycle: Tunables["hosCycle"], days: readonly number[], now: number) {
  const c = new Clocks(CYCLES[cycle], days, now);
  c.restSince = now;
  c.idleSince = now;
  return c;
}

type Place = { id: string; name: string; site: Site; at: Point | undefined; fence: Fence | null };

// The facilities named, as a plan needs them. A site drawn but not geocoded is
// taken to be at its drawing's centre.
async function placesOf(
  db: Pick<Tx, "select">,
  ids: string[],
  zone: string,
  fenceRadius: number,
): Promise<Map<string, Place>> {
  const rows = ids.length
    ? await db
        .select({
          id: facility.id,
          name: facility.name,
          lat: facility.lat,
          lng: facility.lng,
          polygon: facility.geofencePolygon,
          radius: facility.geofenceRadiusMeters,
          hours: facility.hours,
          appointmentRequired: facility.appointmentRequired,
          timezone: facility.timezone,
        })
        .from(facility)
        .where(inArray(facility.id, ids))
    : [];
  return new Map(
    rows.map((r) => [
      r.id,
      {
        id: r.id,
        name: r.name,
        site: { hours: r.hours, appointmentRequired: r.appointmentRequired, zone: r.timezone ?? zone },
        at:
          r.lat !== null && r.lng !== null
            ? { lat: r.lat, lng: r.lng }
            : r.polygon
              ? centreOf(r.polygon)
              : undefined,
        fence: fenceOf(r, fenceRadius),
      },
    ]),
  );
}

// The usual time at each facility: the middle of its last stops in the last
// year, from when the truck could first be served (servedFrom) to departure.
async function usualService(db: Pick<Tx, "execute">, places: Map<string, Place>, now: number) {
  const out = new Map<string, number>();
  if (!places.size) return out;
  const ids = sql.join(
    [...places.keys()].map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const since = new Date(now - 365 * 24 * HOUR).toISOString();
  const ms = (at: SQL) => sql`(extract(epoch from ${at}) * 1000)::float8`;
  const columns = sql`ls.type as type, ${ms(sql`s.actual_arrival`)} as arrived,
    ${ms(sql`s.actual_departure`)} as departed,
    ${ms(sql`coalesce(ls.appointment_start, s.appointment_start)`)} as opens,
    ${ms(sql`coalesce(ls.appointment_end, s.appointment_end, ls.appointment_start, s.appointment_start)`)} as due`;
  // Two branches, so each finds its stops by an index on the facility.
  const result = await db.execute(sql`
    select * from (
      select x.*, row_number() over (partition by facility_id order by departed desc) as n
      from (
        select s.facility_id, ${columns}
        from trip_stop s left join load_stop ls on ls.id = s.load_stop_id
        where s.facility_id in (${ids}) and s.actual_departure > ${since} and s.actual_arrival > ${since}
          and (ls.id is not null or s.kind in ('relay', 'empty_move'))
        union all
        select ls.facility_id, ${columns}
        from load_stop ls join trip_stop s on s.load_stop_id = ls.id
        where ls.facility_id in (${ids}) and s.facility_id is null
          and s.actual_departure > ${since} and s.actual_arrival > ${since}
      ) x
    ) y where n <= ${LEARNED_AT_MOST}`);
  type Past = {
    facility_id: string;
    type: string | null;
    arrived: number;
    departed: number;
    opens: number | null;
    due: number | null;
  };
  const past = result.rows as Past[];
  for (const { id, site } of places.values()) {
    const rows = past.filter((r) => r.facility_id === id);
    if (rows.length < LEARNED_FROM) continue;
    const oldest = Math.min(...rows.map((r) => r.arrived));
    const lists = new Map<HoursService, Opening[] | null>();
    const minutes = rows
      .map((r) => {
        const service = hoursServiceOf(r.type);
        if (!lists.has(service)) lists.set(service, openings(site, service, oldest, now));
        const list = lists.get(service);
        const ready = Math.max(r.arrived, r.opens ?? r.arrived);
        const served = list
          ? servedFrom((at) => openingAt(list, at), { start: r.opens, due: r.due }, r.arrived)
          : ready;
        // Gone before it opened: the hours are wrong, or not kept to.
        return (r.departed - (served !== null && served < r.departed ? served : ready)) / MINUTE;
      })
      .filter((m) => m >= 1 && m <= 1440)
      .sort((a, b) => a - b);
    if (minutes.length < LEARNED_FROM) continue;
    const middle = (minutes.length - 1) / 2;
    const median = ((minutes[Math.floor(middle)] as number) + (minutes[Math.ceil(middle)] as number)) / 2;
    out.set(id, Math.round(median) * MINUTE);
  }
  return out;
}

// What a plan is told of a facility's hours, for one kind of stop: worked out
// once, when first asked.
function hoursOf(site: Site, service: HoursService, now: number, horizon: number): PlanStop["hours"] {
  if (openings(site, service, now, now) === null) return undefined;
  let list: Opening[] | null = null;
  return (at) => {
    // Asked of a time before now only for a truck already there.
    if (at < now) return firstOpening(site, service, at, horizon) ?? null;
    list ??= openings(site, service, now, horizon) ?? [];
    return openingAt(list, at);
  };
}

// A stop as the notes after a plan speak of it.
type Spoken = {
  name: string;
  service: HoursService;
  site: Site | null;
  start: number | null;
  end: number | null;
  arrived: boolean;
  hours: PlanStop["hours"];
};

// What the hours of the places on a plan mean for it (FD4). None of it makes
// the verdict: an appointment made is made, and what closes only moves what
// comes after, which the plan already counts.
function noteHours(spoken: Spoken[], result: PlanResult, prefix: string, warn: (w: PlanWarning) => void) {
  spoken.forEach((s, i) => {
    const r = result.stops[i];
    if (!r || !s.site || s.arrived) return;
    const zone = s.site.zone;
    const due = s.end ?? s.start;
    const made = due !== null && r.arrive <= due;
    const at = (d: number | null) => (d === null ? null : new Date(d));
    const booking = { service: s.service, kind: null, start: at(s.start), end: at(s.end) };
    if (s.start !== null && facilityIssues(s.site, booking).includes("closed")) {
      warn({
        code: "outside_hours",
        message: `${prefix}${s.name} is booked for ${dayAndTime(s.start, zone)}, when it is closed`,
      });
    }
    if (due !== null && !made && s.site.appointmentRequired) {
      warn({
        code: "rebook",
        message: `${prefix}${s.name} takes trucks by appointment only; one that comes late may need a new one`,
      });
    }
    if (!s.hours) return;
    if (r.begin > Math.max(r.arrive, s.start ?? r.arrive)) {
      warn({
        code: "closed_on_arrival",
        message: `${prefix}${s.name} is closed when the truck gets there; it opens ${dayAndTime(r.begin, zone)}`,
      });
    }
    // A set time is the facility's word that it will do the work.
    const open = made && s.end === null ? null : s.hours(r.begin);
    if (open && open.start <= r.begin && open.end < r.depart) {
      warn({
        code: "closes_before_done",
        message: `${prefix}${s.name} closes at ${dayAndTime(open.end, zone)}, before the work there is likely done`,
      });
    }
  });
}

const restOwed = (o: { length: number; berth: boolean }) =>
  `at least ${Math.ceil((o.length / HOUR) * 10) / 10} h ${o.berth ? "in the sleeper berth" : "off duty or in the sleeper berth"}`;

// The same plan with a split, or null when none is found in the days given.
function splitPlan(input: PlanInput, horizon: number): PlanResult | null {
  try {
    return plan({ ...input, split: true }, horizon);
  } catch (err) {
    if (err instanceof PlanTooLong) return null;
    throw err;
  }
}

// The rests of 2 hours and more that are not a full one, waits included.
function shortRests(r: PlanResult): SplitSuggestion["rests"] {
  const rests: Array<{ from: number; to: number }> = [];
  for (const e of r.events) {
    if (e.driver !== null) continue;
    const last = rests.at(-1);
    if (last?.to === e.from) last.to = e.to;
    else rests.push({ from: e.from, to: e.to });
  }
  return rests
    .filter((x) => x.to - x.from >= SPLIT_PART && x.to - x.from < DAILY_REST)
    .map((x) => ({ ...x, berth: x.to - x.from >= SPLIT_BERTH }));
}

async function sleeperBerths(db: Pick<Tx, "select">, ids: string[]): Promise<Map<string, boolean | null>> {
  if (!ids.length) return new Map();
  const rows = await db
    .select({ id: truck.id, berth: truck.sleeperBerth })
    .from(truck)
    .where(inArray(truck.id, [...new Set(ids)]));
  return new Map(rows.map((r) => [r.id, r.berth]));
}

type Ctx = {
  now: number;
  horizon: number;
  mph: number;
  service: number;
  coords: Coords;
  places: Map<string, Place>;
  usual: Map<string, number>;
  // Each trip's legs with the miles a truck route takes, where known.
  routes: Map<string, RoutedLeg[]>;
  warn: (w: PlanWarning) => void;
};

const between = (a: Point | undefined, b: Point | undefined) =>
  a && b ? haversineMiles(a.lat, a.lng, b.lat, b.lng) : null;

// How far from where the trip before ended the truck may be for the routed
// miles from there to stand.
const NEAR_START = 2;

// Miles of each leg, the first being the run to the first stop. Entered miles
// win: loaded miles are shared over the legs by the distance between their
// stops, evenly when a facility has no coordinates. With every leg between the
// stops routed (src/routing/), they are shared over those with freight aboard,
// and the empty ones take their routed miles. Miles not entered are the routed ones, else
// estimated from the straight line; estimated says which.
function legMiles(row: TripRecord, from: Point | undefined, ctx: Ctx) {
  const stops = row.stops.filter((s) => s.skippedAt === null);
  const at = (i: number) => ctx.coords.get(stops[i]?.place.id ?? "");
  const straight = stops.map((_, i) => (i === 0 ? between(from, at(0)) : between(at(i - 1), at(i))));
  // Calculated miles are the routed ones summed: the legs say more.
  const entered = (miles: string | null, source: string | null) =>
    miles === null || source === "calculated" ? null : Number(miles);
  const loaded = entered(row.loadedMiles, row.loadedMilesSource);
  const deadhead = entered(row.deadheadMiles, row.deadheadMilesSource);
  const routes = ctx.routes.get(row.id) ?? [];
  const road = stops.map((_, i) => routes[i]?.miles ?? null);
  const begins = routes[0]?.from ?? undefined;
  const away = between(from, begins);
  if (away === null || away > NEAR_START) road[0] = null;
  // A first leg is freight's when it was aboard before the trip's first stop.
  const freight = road.map((m, i) => !!routes[i]?.loaded && (i > 0 || m !== null));
  const freightMiles = road.reduce((sum: number, m, i) => sum + (freight[i] ? (m ?? 0) : 0), 0);
  if (loaded !== null && freightMiles > 0 && road.slice(1).every((m) => m !== null)) {
    const empty = road.reduce((sum: number, m, i) => sum + (i > 0 && !freight[i] ? (m as number) : 0), 0);
    const line = straight[0] ?? null;
    const lead = road[0] ?? (line === null ? null : line * ROAD_FACTOR);
    // Deadhead entered may be the run to the first stop alone, or all the
    // trip's empty miles: never less for that run than is known of it.
    const first =
      deadhead === null
        ? lead
        : deadhead < empty || lead === null
          ? deadhead
          : Math.max(deadhead - empty, Math.min(deadhead, lead));
    return {
      stops,
      straight,
      miles: road.map((m, i) =>
        freight[i] ? (loaded * (m as number)) / freightMiles : i === 0 ? first : (m as number),
      ),
      estimated: road.map(
        (m, i) => i === 0 && !freight[0] && deadhead === null && m === null && line !== null,
      ),
    };
  }
  const legs = straight.slice(1);
  const sum = legs.every((d) => d !== null) ? legs.reduce((a: number, d) => a + (d as number), 0) : 0;
  const estimated = straight.map(() => false);
  const miles: Array<number | null> = straight.map((d, i) => {
    if (i === 0) {
      if (deadhead !== null) return deadhead;
      if (road[0] != null) return road[0];
      estimated[0] = d !== null;
      return d === null ? null : d * ROAD_FACTOR;
    }
    if (loaded !== null) return sum > 0 ? (loaded * (d as number)) / sum : loaded / legs.length;
    const known = road[i] ?? null;
    if (known !== null) return known;
    estimated[i] = d !== null;
    return d === null ? null : d * ROAD_FACTOR;
  });
  return { stops, straight, miles, estimated };
}

// The trip's stops still to be made, with the miles left to each.
// `stopped`: since when its drivers have been at rest. `moving`: its positions
// show it on the way to its first stop. `last`: the latest of its own.
function stopsLeft(
  row: TripRecord,
  truck: Truck | null,
  from: Point | undefined,
  stopped: number | null,
  moving: boolean,
  last: (Point & { recordedAt: Date }) | undefined,
  ctx: Ctx,
) {
  const { stops, straight, miles, estimated } = legMiles(row, from, ctx);
  const next = stops.findIndex((s) => s.actualDeparture === null);
  if (next < 0) return { left: [], refs: [], spoken: [], rolling: false, there: false, unknown: false };
  const current = stops[next] as (typeof stops)[number];
  const left = stops[next - 1]?.actualDeparture?.getTime() ?? null;
  const toNext = ctx.coords.get(current.place.id);
  const since = row.dispatchedAt && Math.max(left ?? row.dispatchedAt.getTime(), ctx.now - MOVING_FRESH);
  // Inside the stop's fence: there, though its arrival is not written until it
  // has stayed a while (src/positions/geofence.ts), or not at all.
  const fence = ctx.places.get(current.place.id)?.fence;
  const inside =
    !!fence &&
    !current.geofencePaused &&
    !!last &&
    since !== null &&
    last.recordedAt.getTime() >= since &&
    insideFence(last, fence);
  const there = current.actualArrival !== null || inside;
  let rolling = false;
  let first = miles[next] ?? null;
  let measured = false;
  if (there) {
    first = 0;
    // This crew drove here, so it needs no inspection to go on, unless it has
    // been here long enough for a rest that hours entered since don't show.
    const here = current.actualArrival?.getTime() ?? ctx.now;
    rolling = ctx.now - here < SPLIT_BERTH && (moving || (left !== null && left >= row.crewSince.getTime()));
  } else if (since !== null) {
    const seen = truck && truck.at >= since ? truck : null;
    const line = seen ? between(seen, toNext) : null;
    // By the road, the miles the trip's map shows (milesToNextStop).
    const leg = ctx.routes.get(row.id)?.find((l) => l.stopId === current.id);
    const road = seen && leg ? (alongLeg(leg, seen)?.miles ?? null) : null;
    if (road !== null) {
      first = road;
      measured = true;
      rolling = left !== null || moving;
    } else if (line !== null) {
      // As winding as the whole leg is, when that is known.
      const whole = straight[next];
      const factor =
        first !== null && whole && whole > 1 && next > 0
          ? Math.min(2, Math.max(1, first / whole))
          : ROAD_FACTOR;
      first = line * factor;
      measured = true;
      rolling = left !== null || moving;
    } else if (left !== null && first !== null) {
      const until = Math.max(left, Math.min(ctx.now, stopped ?? ctx.now));
      first = Math.max(0, first - ctx.mph * Math.min(11, (until - left) / HOUR));
      rolling = true;
      ctx.warn({
        code: "progress_estimated",
        message: `${row.tripNumber}: no recent position; taken to have driven since leaving the last stop`,
      });
    }
  }
  const remaining = stops.slice(next);
  const legs = [first, ...miles.slice(next + 1)];
  // Of the legs still to drive: one behind the truck, or measured from where it
  // is, is no guess.
  const reached = measured || there;
  if (estimated.some((guess, i) => guess && (reached ? i > next : i >= next))) {
    ctx.warn({
      code: "miles_estimated",
      message: `${row.tripNumber}: miles not entered or routed are estimated from the distance between places`,
    });
  }
  const missing = legs.slice(1).some((m) => m === null) || (legs[0] === null && left !== null);
  if (missing) {
    throw hoursPlan(
      `Trip ${row.tripNumber} has no loaded miles, and a facility without coordinates to estimate them from`,
    );
  }
  const unknown = legs[0] === null;
  if (unknown) {
    ctx.warn({
      code: "miles_unknown",
      message: `${row.tripNumber}: the miles to the first stop are not known, and are left out`,
    });
  }
  const unscheduled = remaining.filter((s) => s.unscheduled && !s.actualArrival).length;
  if (unscheduled) {
    ctx.warn({
      code: "unscheduled",
      message: `${row.tripNumber}: ${unscheduled} stop${unscheduled === 1 ? " has" : "s have"} no appointment yet`,
    });
  }
  const outside = [
    ...new Set(remaining.map((s) => s.place.state).filter((s) => !FEDERAL.has(s.toUpperCase()))),
  ];
  if (outside.length) {
    ctx.warn({
      code: "outside_rules",
      message: `${row.tripNumber}: other hours of service rules apply in ${outside.join(", ")}`,
    });
  }
  const out: PlanStop[] = remaining.map((s, i) => {
    const freight = SERVICE_STOP_KINDS.includes(s.type);
    let service = freight
      ? (ctx.usual.get(s.place.id) ?? ctx.service)
      : s.type === "waypoint"
        ? 0
        : OTHER_STOP;
    const due = (s.plannedEnd ?? s.plannedStart)?.getTime() ?? null;
    const hours =
      s.type === "waypoint" ? undefined : hoursOf(s.site, hoursServiceOf(s.type), ctx.now, ctx.horizon);
    let opens = s.plannedStart?.getTime() ?? null;
    if (s.actualArrival) {
      // Work began, or will, when the truck was there and the place open.
      const arrived = s.actualArrival.getTime();
      const ready = Math.max(arrived, opens ?? arrived);
      const began = hours ? (servedFrom(hours, { start: opens, due }, arrived) ?? ready) : ready;
      service = Math.max(0, service - Math.max(0, ctx.now - began));
      opens = began;
    }
    return {
      miles: legs[i] ?? 0,
      service,
      opens,
      // Whether a stop already reached was late is known, not planned.
      due: s.actualArrival ? null : due,
      ...(hours && !s.actualArrival ? { hours } : {}),
    };
  });
  const spoken = remaining.map(
    (s, i): Spoken => ({
      name: s.label ?? s.loadStop?.label ?? s.place.name,
      service: hoursServiceOf(s.type),
      site: s.type === "waypoint" ? null : s.site,
      start: s.plannedStart?.getTime() ?? null,
      end: s.plannedEnd?.getTime() ?? null,
      arrived: s.actualArrival !== null,
      hours: out[i]?.hours,
    }),
  );
  return { left: out, refs: remaining, spoken, rolling, there, unknown };
}

const crewIds = (row: Pick<TripRecord, "driverId" | "coDriverId">) =>
  [row.driverId, row.coDriverId].filter((d): d is string => d !== null);

const sameCrew = (a: Member[], b: Member[]) => a.length === b.length && a.every((m) => b.includes(m));

const OPEN = ["planned", "assigned", "dispatched", "in_transit"];
const UNDER_WAY = ["dispatched", "in_transit"] as const;

// The trips finished before this one, first to last: the chain of previous
// trips that leads here (its truck comes from them, whoever drives), and the
// one the first of those drivers is on now.
async function earlierTrips(
  db: Pick<Tx, "select">,
  driverIds: string[],
  target: TripRecord | null,
  warn: (w: PlanWarning) => void,
): Promise<TripRecord[]> {
  if (target && (UNDER_WAY as readonly string[]).includes(target.status)) return [];
  const chain: TripRecord[] = [];
  let at = target?.previousTripId ?? null;
  while (at !== null) {
    const previous = await findTrip(db, at);
    if (!previous || !OPEN.includes(previous.status)) break;
    if (chain.length === MAX_EARLIER_TRIPS) {
      warn({
        code: "earlier_trip_unplanned",
        message: `More than ${MAX_EARLIER_TRIPS} trips come before this one; the first are left out`,
      });
      break;
    }
    chain.unshift(previous);
    // Whatever came before one under way no longer holds anyone up.
    if ((UNDER_WAY as readonly string[]).includes(previous.status)) break;
    at = previous.previousTripId;
  }
  const lead = (chain[0] ? crewIds(chain[0]) : driverIds)[0];
  const busy = [...new Set([...driverIds, ...chain.flatMap(crewIds)])];
  const trucks = [
    ...new Set(
      [...chain, ...(target ? [target] : [])].flatMap((x) => (x.truckId === null ? [] : [x.truckId])),
    ),
  ];
  if (!busy.length && !trucks.length) return chain;
  const ids = await db
    .select({ id: trip.id })
    .from(trip)
    .where(
      and(
        inArray(trip.status, [...UNDER_WAY]),
        or(
          busy.length ? inArray(trip.driverId, busy) : undefined,
          busy.length ? inArray(trip.coDriverId, busy) : undefined,
          trucks.length ? inArray(trip.truckId, trucks) : undefined,
        ),
      ),
    );
  const active = await findTrips(
    db,
    ids.map((r) => r.id),
  );
  let joined = false;
  for (const row of active) {
    if (row.id === target?.id || chain.some((c) => c.id === row.id)) continue;
    if (!joined && lead !== undefined && crewIds(row).includes(lead)) {
      chain.unshift(row);
      joined = true;
    } else {
      warn({
        code: "busy_elsewhere",
        message: `A driver or the truck is still on trip ${row.tripNumber}, which this plan does not wait for`,
        about: row,
      });
    }
  }
  return chain;
}

export type PlanOptions = {
  now?: Date;
  startAt?: Date | undefined;
  mph?: number | undefined;
  // Whether rests may be split: left out, only for a driver whose hours say
  // they are doing it, and otherwise suggested where it makes a late plan on time.
  split?: boolean | undefined;
  // Without the latest start, for a caller that has no use for it.
  leave?: boolean;
  // Hours as of now already read, not to be read again.
  hours?: DriverHours[];
};

// What a plan asks for when there is no trip yet: the stops, and either a
// driver on file or hours given with the request (or neither: a rested driver).
export type LooseStop = {
  name: string | null;
  miles: number;
  // Null: the facility's usual time, else the tenant's.
  service: number | null;
  start: number | null;
  end: number | null;
  // Where it is, for its hours, usual time and name.
  facilityId: string | null;
  type: HoursService;
};
export type Loose = { stops: LooseStop[]; driverId: string | null; given: Statement | null };

// Plans a trip, or loose stops for the drivers named, after what those
// drivers are already doing. Problems: trip-state for a trip that is over,
// hours-plan when the miles or the hours give no plan.
export async function planTrip(
  db: Pick<Tx, "select" | "execute">,
  what: { trip: TripRecord } | Loose,
  options: PlanOptions = {},
): Promise<Planned & { refs: TripRecord["stops"]; places: Array<{ name: string | null; zone: string }> }> {
  const now = (options.now ?? new Date()).getTime();
  const tunables = await tenantTunables(db);
  const cycle = tunables.hosCycle;
  const warnings: PlanWarning[] = [];
  const warn = (w: PlanWarning) => void warnings.push(w);
  const target = "trip" in what ? what.trip : null;
  if (target && !OPEN.includes(target.status)) throw tripState(`A ${target.status} trip is not planned`);
  const driverIds = target ? crewIds(target) : "trip" in what || !what.driverId ? [] : [what.driverId];
  const earlier = await earlierTrips(db, driverIds, target, warn);

  const found = new Map((options.hours ?? []).map((h) => [h.driver.id, h]));
  const asked = [...new Set([...driverIds, ...earlier.flatMap(crewIds)])].filter((id) => !found.has(id));
  for (const h of await hoursNow(db, asked, now)) found.set(h.driver.id, h);
  const lead = driverIds[0] === undefined ? undefined : found.get(driverIds[0]);
  const zone = lead?.zone ?? (await fleetZone(db));
  const days = lead?.days ?? planDays(now, zone);
  const members = new Map<string, Member>();
  const crewOf = (ids: string[], about?: TripRecord): Member[] => {
    const crew = ids.flatMap((id) => {
      const h = found.get(id);
      if (!h) return [];
      const known = members.get(id) ?? memberFrom(h, cycle, now, (w) => warn(about ? { ...w, about } : w));
      members.set(id, known);
      return [known];
    });
    return crew.length
      ? crew
      : [{ driver: null, hours: null, clocks: rested(cycle, days, now), assumed: true }];
  };
  const crew =
    "given" in what && what.given ? [givenMember(what.given, cycle, days, now)] : crewOf(driverIds);
  if (target && !driverIds.length) {
    warn({ code: "no_driver", message: "No driver is assigned; planned for a rested one" });
  }

  const all = target ? [...earlier, target] : earlier;
  const loose = "stops" in what ? what.stops : [];
  const places = await placesOf(
    db,
    [
      ...new Set([
        ...all.flatMap((t) => t.stops.map((s) => s.place.id)),
        ...loose.flatMap((s) => (s.facilityId === null ? [] : [s.facilityId])),
      ]),
    ],
    zone,
    tunables.geofenceRadiusMeters,
  );
  if (loose.some((s) => s.facilityId !== null && !places.has(s.facilityId))) {
    throw facilityUnavailable("No facility has one of these facilityId values");
  }
  const coords: Coords = new Map([...places].flatMap(([id, p]) => (p.at ? [[id, p.at] as const] : [])));
  // The first of them alone may have a truck on its way: its lines, to place it.
  const routes = new Map([
    ...(await routesOf(db, all.slice(0, 1), { lines: !!all[0]?.dispatchedAt, seen: all.slice(0, 1) })),
    ...(await routesOf(db, all.slice(1))),
  ]);
  const mph = options.mph ?? tunables.hosAverageSpeedMph;
  const usual = await usualService(db, places, now);
  const service = tunables.hosServiceMinutes * MINUTE;
  const preTrip = tunables.hosPreTripMinutes * MINUTE;
  const horizon = Math.max(now, options.startAt?.getTime() ?? now) + MAX_PLAN;

  // Each driver's clocks as the last trip they were planned on left them.
  const clocks = new Map<Member, { at: number; c: Clocks }>();
  const readyAt = (m: Member, at: number): Clocks => {
    const last = clocks.get(m) ?? { at: now, c: m.clocks };
    if (at <= last.at) return last.c;
    const c = last.c.copy();
    c.rest(last.at, at, c.inBerth);
    return c;
  };
  // Whether these drivers' rests are split in this truck.
  const splits = (who: Member[], berth: boolean | null, about?: TripRecord) => {
    const wanted = options.split ?? who.some((m) => m.clocks.midSplit);
    if (!wanted || berth !== false) return wanted;
    warn({
      code: "no_sleeper_berth",
      message: `${about ? `${about.tripNumber}: ` : ""}the truck has no sleeper berth; planned with full rests`,
      ...(about ? { about } : {}),
    });
    return false;
  };
  const runPlan = (who: Member[], stops: PlanStop[], startAt: number, rolling: boolean, split: boolean) => {
    const input: PlanInput = {
      startAt,
      crew: who.map((m) => readyAt(m, startAt)),
      stops,
      mph,
      preTrip,
      rolling,
      split,
    };
    try {
      const result = plan(input, horizon);
      who.forEach((m, i) => {
        clocks.set(m, { at: result.finishAt, c: result.crew[i] as Clocks });
      });
      return { input, result };
    } catch (err) {
      if (err instanceof PlanTooLong) throw hoursPlan("The stops can't be reached within 30 days");
      throw err;
    }
  };

  const loner = !target && driverIds[0] !== undefined ? await currentTruckOf(db, driverIds[0]) : null;
  const berths = await sleeperBerths(
    db,
    [...all.map((t) => t.truckId), loner].filter((x): x is string => x !== null),
  );

  const after: Planned["after"] = [];
  let at = options.startAt ? Math.max(now, options.startAt.getTime()) : now;
  const looseSite = (s: LooseStop) => (s.facilityId === null ? undefined : places.get(s.facilityId));
  let stops: PlanStop[] = loose.map((s) => {
    const site = looseSite(s)?.site;
    const hours = site && hoursOf(site, s.type, now, horizon);
    return {
      miles: s.miles,
      service: s.service ?? usual.get(s.facilityId ?? "") ?? service,
      opens: s.start,
      due: s.end ?? s.start,
      ...(hours ? { hours } : {}),
    };
  });
  let spoken: Spoken[] = loose.map((s, i) => ({
    name: s.name ?? looseSite(s)?.name ?? `Stop ${i + 1}`,
    service: s.type,
    site: looseSite(s)?.site ?? null,
    start: s.start,
    end: s.end,
    arrived: false,
    hours: stops[i]?.hours,
  }));
  let refs: TripRecord["stops"] = [];
  let rolling = false;
  let started = false;
  let there = false;
  let from: Point | undefined;
  let before: { who: Member[]; inspect: boolean } | null = null;
  for (const [i, row] of all.entries()) {
    const own = row.id === target?.id;
    const who = own ? crew : crewOf(crewIds(row), row);
    if (!own && who.every((m) => m.driver === null)) {
      warn({ code: "no_driver", message: `${row.tripNumber}: no driver is assigned`, about: row });
    }
    const stopped = stoppedSince(who);
    let truck: Truck | null = null;
    let moving = false;
    let last: Awaited<ReturnType<typeof latestOnTrip>>;
    if (i === 0 && row.truckId !== null) {
      const [p] = await latestTruckPositions(db, [row.truckId]);
      if (p) truck = { lat: p.lat, lng: p.lng, at: new Date(p.recorded_at).getTime() };
      if (truck && now - truck.at <= START_FRESH) from = truck;
      const saidAt = Math.max(...who.map((m) => knownAt(m, now)));
      if (truck && row.dispatchedAt) {
        last = await latestOnTrip(db, row);
        // Drivers entered as at rest: only what it did after that counts.
        moving = await setOff(db, row, Math.max(row.dispatchedAt.getTime(), stopped === null ? 0 : saidAt));
      }
      if (truck && stopped !== null) {
        const said = new Date(saidAt);
        if (moving || (await movedSince(db, row.truckId, said, truck))) {
          warn({
            code: "truck_moved",
            message: `${row.tripNumber}: the truck has moved since its driver was entered as at rest; enter the hours again`,
            ...(own ? {} : { about: row }),
          });
        }
      }
    }
    if (i === 0 && !from && row.previousTripId !== null) {
      const previous = await findTrip(db, row.previousTripId);
      // As the trip's origin: nobody knows after a cancelled trip (TR19).
      const last =
        previous?.cancelledAt === null
          ? previous.stops.filter((s) => s.skippedAt === null).at(-1)
          : undefined;
      if (last) {
        from = (await placesOf(db, [last.place.id], zone, tunables.geofenceRadiusMeters)).get(
          last.place.id,
        )?.at;
      }
    }
    const ctx: Ctx = {
      now,
      horizon,
      mph,
      service,
      coords,
      places,
      usual,
      routes,
      warn: (w) => warn(own ? w : { ...w, about: row }),
    };
    let part: ReturnType<typeof stopsLeft> | null = null;
    try {
      part = stopsLeft(row, truck, from, stopped, moving, last?.position, ctx);
    } catch (err) {
      // An earlier trip that can't be planned leaves its hours out, and says so.
      if (own || !(err instanceof Problem)) throw err;
      warn({
        code: "earlier_trip_unplanned",
        message: `${err.detail}; the time it takes is left out of this plan`,
        about: row,
      });
    }
    if (i === 0) started = !!part?.rolling || row.stops.some((s) => s.actualArrival !== null);
    there = !!part?.there;
    // Straight on from the trip before with the same drivers, or already
    // moving: no pre-trip. Drivers at rest inspect the truck first, unless its
    // positions show it has set off since.
    const goesOn: boolean =
      i === 0
        ? !!part?.rolling && (stopped === null || moving)
        : before !== null && !before.inspect && sameCrew(before.who, who);
    before = null;
    if (own) {
      stops = part?.left ?? [];
      refs = part?.refs ?? [];
      spoken = part?.spoken ?? [];
      rolling = goesOn;
    } else {
      if (part?.left.length) {
        const berth = row.truckId === null ? null : (berths.get(row.truckId) ?? null);
        const { result } = runPlan(who, part.left, at, goesOn, splits(who, berth, row));
        noteHours(part.spoken, result, `${row.tripNumber}: `, (w) => warn({ ...w, about: row }));
        at = result.finishAt;
        before = { who, inspect: result.inspect };
      }
      after.push({ trip: row, finishAt: at });
    }
    const end = row.stops.filter((s) => s.skippedAt === null).at(-1);
    from = end ? coords.get(end.place.id) : undefined;
  }
  if (target && !refs.length) throw hoursPlan("The trip has no stop left to plan");
  if (options.startAt && (started || after.length)) {
    throw hoursPlan(
      after.length
        ? "The driver has an earlier trip to finish; this one is planned from when that ends"
        : "The trip is under way; it is planned from now, not from startAt",
    );
  }

  const truckId = target ? target.truckId : loner;
  const berth = truckId === null ? null : (berths.get(truckId) ?? null);
  const split = splits(crew, berth);
  const { input, result } = runPlan(crew, stops, at, rolling, split);
  noteHours(spoken, result, "", warn);
  crew.forEach((m, i) => {
    const owes = result.crew[i]?.owes;
    if (!owes) return;
    warn({
      code: "split_unfinished",
      message:
        `${m.driver?.name ?? "The driver"}: this counts on a split rest. Unless its other part is already ` +
        `taken, ${restOwed(owes)} must follow`,
    });
  });
  const verdictOf = (r: PlanResult): PlanVerdict =>
    r.stops.some((s) => s.lateBy > 0)
      ? "late"
      : warnings.some((w) => UNSURE.has(w.code)) ||
          crew.some((m) => m.assumed) ||
          stops.every((s) => s.due === null)
        ? "unknown"
        : "on_time";
  const verdict = verdictOf(result);
  let suggestion: SplitSuggestion | null = null;
  if (
    verdict === "late" &&
    !split &&
    options.split === undefined &&
    tunables.hosSplitSleeper === "suggest" &&
    berth !== false &&
    !crew.some((m) => m.assumed)
  ) {
    const found = splitPlan(input, horizon);
    if (found && verdictOf(found) !== "late") {
      suggestion = {
        verdict: verdictOf(found),
        finishAt: found.finishAt,
        rests: shortRests(found),
        owes: found.crew.flatMap((c, driver) => (c.owes ? [{ driver, ...c.owes }] : [])),
      };
    }
  }
  const free = !started && !there && !after.length && !warnings.some((w) => w.code === "miles_unknown");
  return {
    now,
    zone,
    crew,
    mph,
    after,
    result,
    leave:
      options.leave !== false && free && verdict !== "late"
        ? leaveBy(
            result.choices ? { ...input, choices: result.choices } : { ...input, split: false },
            horizon,
          )
        : null,
    verdict,
    split,
    suggestion,
    warnings,
    refs,
    places: loose.map((s) => ({
      name: s.name ?? looseSite(s)?.name ?? null,
      zone: looseSite(s)?.site.zone ?? zone,
    })),
  };
}

// What dispatch says when the hours entered can't make an appointment (HS10):
// a warning, never a refusal, and nothing at all without usable hours for
// every driver or when the trip can't be planned.
export async function hoursWarnings(
  db: Pick<Tx, "select" | "execute">,
  row: TripRecord,
  now = new Date(),
): Promise<string[]> {
  try {
    // Dispatch holds the fleet's lock: nothing more is read without hours.
    const hours = await hoursNow(db, crewIds(row), now.getTime());
    if (!hours.length || hours.some((h) => !h.projection.usable)) return [];
    const planned = await planTrip(db, { trip: row }, { now, leave: false, hours });
    if (planned.verdict !== "late" || planned.crew.some((m) => m.assumed)) return [];
    const own = planned.result.stops;
    const first = own.findIndex((s) => s.lateBy > 0);
    const stop = planned.refs[first];
    const lateBy = Math.ceil((own[first]?.lateBy ?? 0) / MINUTE);
    if (!stop) return [];
    const by = lateBy < 60 ? `${lateBy} min` : `${Math.floor(lateBy / 60)} h ${lateBy % 60} min`;
    const owed = planned.suggestion?.owes[0];
    const but = planned.suggestion
      ? `; splitting the rest in a sleeper berth would make it${owed ? `, with ${restOwed(owed)} after` : ""}`
      : "";
    return [
      `Hours of service: with the hours entered, stop ${stop.position} (${stop.place.name}) would be reached about ${by} late${but}`,
    ];
  } catch (err) {
    if (err instanceof Problem) return [];
    throw err;
  }
}
