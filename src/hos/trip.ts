import { and, desc, eq, gte, inArray, lte, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { facility, position, SERVICE_STOP_KINDS, trip } from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { hoursPlan, Problem, tripState } from "../http/problems.js";
import { haversineMiles } from "../ifta/distance.js";
import { latestTruckPositions } from "../positions/store.js";
import { type Tunables, tenantTunables } from "../tenancy/settings.js";
import { findTrip, findTrips, type TripRecord } from "../trips/store.js";
import { leaveBy, type PlanInput, type PlanResult, type PlanStop, PlanTooLong, plan } from "./plan.js";
import { Clocks, CYCLES, HOUR, MINUTE, project, type Statement } from "./rules.js";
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
// A stop that is not freight work: fuel, a terminal, maintenance.
const OTHER_STOP = 30 * MINUTE;
// Past stops at a facility needed before their usual time there is used.
const LEARNED_FROM = 3;
// The lower 48 states, whose federal rules these are.
const FEDERAL = new Set(
  (
    "AL AZ AR CA CO CT DE DC FL GA ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND " +
    "OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY"
  ).split(" "),
);

export const PLAN_WARNINGS = [
  "no_driver",
  "no_hours",
  "hours_aged",
  "miles_unknown",
  "miles_estimated",
  "progress_estimated",
  "unscheduled",
  "outside_rules",
  "busy_elsewhere",
  "earlier_trip_unplanned",
  "truck_moved",
] as const;
// about: the other trip it speaks of, which not every caller may know of
// (src/policy/hos.ts presentWarning).
export type PlanWarning = { code: (typeof PLAN_WARNINGS)[number]; message: string; about?: TripRecord };
// What leaves a plan guessing too much to say on time.
const UNSURE: ReadonlySet<PlanWarning["code"]> = new Set([
  "no_driver",
  "no_hours",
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
  warnings: PlanWarning[];
};

type Point = { lat: number; lng: number };
type Coords = Map<string, Point>;
type Truck = Point & { at: number };

const REASON = {
  none: "no hours have been entered",
  too_old: "the hours entered are too old to use",
  moved_since: "a trip stop was reached since the hours were entered",
} as const;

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

// The usual time at each facility: the middle of its stops in the last year,
// from the later of arrival and appointment to departure.
async function usualService(db: Pick<Tx, "execute">, facilityIds: string[], now: number) {
  const out = new Map<string, number>();
  if (!facilityIds.length) return out;
  const ids = sql.join(
    facilityIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const since = new Date(now - 365 * 24 * HOUR).toISOString();
  // Two branches, so each finds its stops by an index on the facility.
  const minutes = sql`extract(epoch from s.actual_departure
    - greatest(s.actual_arrival, ls.appointment_start, s.appointment_start)) / 60`;
  const result = await db.execute(sql`
    select facility_id, percentile_cont(0.5) within group (order by minutes) as minutes
    from (
      select s.facility_id, ${minutes} as minutes
      from trip_stop s left join load_stop ls on ls.id = s.load_stop_id
      where s.facility_id in (${ids}) and s.actual_departure > ${since}
        and (ls.id is not null or s.kind in ('relay', 'empty_move'))
      union all
      select ls.facility_id, ${minutes} as minutes
      from load_stop ls join trip_stop s on s.load_stop_id = ls.id
      where ls.facility_id in (${ids}) and s.facility_id is null and s.actual_departure > ${since}
    ) x
    where minutes between 1 and 1440
    group by facility_id having count(*) >= ${LEARNED_FROM}`);
  for (const r of result.rows as Array<{ facility_id: string; minutes: number | string }>) {
    out.set(r.facility_id, Math.round(Number(r.minutes)) * MINUTE);
  }
  return out;
}

type Ctx = {
  now: number;
  mph: number;
  service: number;
  coords: Coords;
  usual: Map<string, number>;
  warn: (w: PlanWarning) => void;
};

const between = (a: Point | undefined, b: Point | undefined) =>
  a && b ? haversineMiles(a.lat, a.lng, b.lat, b.lng) : null;

// Miles of each leg, the first being the run to the first stop. Entered
// loaded miles are shared over the legs by the distance between their stops,
// evenly when a facility has no coordinates.
function legMiles(row: TripRecord, from: Point | undefined, ctx: Ctx) {
  const stops = row.stops.filter((s) => s.skippedAt === null);
  const at = (i: number) => ctx.coords.get(stops[i]?.place.id ?? "");
  const straight = stops.map((_, i) => (i === 0 ? between(from, at(0)) : between(at(i - 1), at(i))));
  const loaded = row.loadedMiles === null ? null : Number(row.loadedMiles);
  const legs = straight.slice(1);
  const sum = legs.every((d) => d !== null) ? legs.reduce((a: number, d) => a + (d as number), 0) : 0;
  let estimated = false;
  const miles: Array<number | null> = straight.map((d, i) => {
    if (i === 0) {
      if (row.deadheadMiles !== null) return Number(row.deadheadMiles);
      if (d !== null) estimated = true;
      return d === null ? null : d * ROAD_FACTOR;
    }
    if (loaded !== null) return sum > 0 ? (loaded * (d as number)) / sum : loaded / legs.length;
    if (d !== null) estimated = true;
    return d === null ? null : d * ROAD_FACTOR;
  });
  return { stops, straight, miles, estimated };
}

// The trip's stops still to be made, with the miles left to each.
// `stopped`: since when its drivers have been at rest.
function stopsLeft(
  row: TripRecord,
  truck: Truck | null,
  from: Point | undefined,
  stopped: number | null,
  ctx: Ctx,
) {
  const { stops, straight, miles, estimated } = legMiles(row, from, ctx);
  const next = stops.findIndex((s) => s.actualDeparture === null);
  if (next < 0) return { left: [], refs: [], rolling: false, unknown: false };
  const current = stops[next] as (typeof stops)[number];
  const left = stops[next - 1]?.actualDeparture?.getTime() ?? null;
  const toNext = ctx.coords.get(current.place.id);
  let rolling = false;
  let first = miles[next] ?? null;
  let measured = false;
  if (current.actualArrival) first = 0;
  else if (row.dispatchedAt !== null) {
    const since = Math.max(left ?? row.dispatchedAt.getTime(), ctx.now - MOVING_FRESH);
    const line = truck && truck.at >= since ? between(truck, toNext) : null;
    if (line !== null) {
      // As winding as the whole leg is, when that is known.
      const whole = straight[next];
      const factor =
        first !== null && whole && whole > 1 && next > 0
          ? Math.min(2, Math.max(1, first / whole))
          : ROAD_FACTOR;
      first = line * factor;
      measured = true;
      rolling = left !== null;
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
  if (estimated && !(measured && remaining.length === 1)) {
    ctx.warn({
      code: "miles_estimated",
      message: `${row.tripNumber}: miles not entered are estimated from the distance between places`,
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
    if (s.actualArrival) {
      const began = Math.max(s.actualArrival.getTime(), s.plannedStart?.getTime() ?? 0);
      service = Math.max(0, service - Math.max(0, ctx.now - began));
    }
    return {
      miles: legs[i] ?? 0,
      service,
      opens: s.plannedStart?.getTime() ?? null,
      // Whether a stop already reached was late is known, not planned.
      due: s.actualArrival ? null : ((s.plannedEnd ?? s.plannedStart)?.getTime() ?? null),
    };
  });
  return { left: out, refs: remaining, rolling, unknown };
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
  // Without the latest start, for a caller that has no use for it.
  leave?: boolean;
};

// What a plan asks for when there is no trip yet: the stops, and either a
// driver on file or hours given with the request (or neither: a rested driver).
export type Loose = { stops: PlanStop[]; driverId: string | null; given: Statement | null };

// Plans a trip, or loose stops for the drivers named, after what those
// drivers are already doing. Problems: trip-state for a trip that is over,
// hours-plan when the miles or the hours give no plan.
export async function planTrip(
  db: Pick<Tx, "select" | "execute">,
  what: { trip: TripRecord } | Loose,
  options: PlanOptions = {},
): Promise<Planned & { refs: TripRecord["stops"] }> {
  const now = (options.now ?? new Date()).getTime();
  const tunables = await tenantTunables(db);
  const cycle = tunables.hosCycle;
  const warnings: PlanWarning[] = [];
  const warn = (w: PlanWarning) => void warnings.push(w);
  const target = "trip" in what ? what.trip : null;
  if (target && !OPEN.includes(target.status)) throw tripState(`A ${target.status} trip is not planned`);
  const driverIds = target ? crewIds(target) : "trip" in what || !what.driverId ? [] : [what.driverId];
  const earlier = await earlierTrips(db, driverIds, target, warn);

  const found = new Map(
    (await hoursNow(db, [...new Set([...driverIds, ...earlier.flatMap(crewIds)])], now)).map((h) => [
      h.driver.id,
      h,
    ]),
  );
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
  const facilities = [...new Set(all.flatMap((t) => t.stops.map((s) => s.place.id)))];
  const coords: Coords = new Map();
  if (facilities.length) {
    const rows = await db
      .select({ id: facility.id, lat: facility.lat, lng: facility.lng })
      .from(facility)
      .where(inArray(facility.id, facilities));
    for (const r of rows) if (r.lat !== null && r.lng !== null) coords.set(r.id, { lat: r.lat, lng: r.lng });
  }
  const mph = options.mph ?? tunables.hosAverageSpeedMph;
  const usual = await usualService(db, facilities, now);
  const service = tunables.hosServiceMinutes * MINUTE;
  const preTrip = tunables.hosPreTripMinutes * MINUTE;
  const horizon = Math.max(now, options.startAt?.getTime() ?? now) + MAX_PLAN;

  // Each driver's clocks as the last trip they were planned on left them.
  const clocks = new Map<Member, { at: number; c: Clocks }>();
  const readyAt = (m: Member, at: number): Clocks => {
    const last = clocks.get(m) ?? { at: now, c: m.clocks };
    if (at <= last.at) return last.c;
    const c = last.c.copy();
    c.rest(last.at, at);
    return c;
  };
  const runPlan = (who: Member[], stops: PlanStop[], startAt: number, rolling: boolean) => {
    const input: PlanInput = {
      startAt,
      crew: who.map((m) => readyAt(m, startAt)),
      stops,
      mph,
      preTrip,
      rolling,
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

  const after: Planned["after"] = [];
  let at = options.startAt ? Math.max(now, options.startAt.getTime()) : now;
  let stops: PlanStop[] = "stops" in what ? what.stops : [];
  let refs: TripRecord["stops"] = [];
  let rolling = false;
  let started = false;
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
    if (i === 0 && row.truckId !== null) {
      const [p] = await latestTruckPositions(db, [row.truckId]);
      if (p) truck = { lat: p.lat, lng: p.lng, at: new Date(p.recorded_at).getTime() };
      if (truck && now - truck.at <= START_FRESH) from = truck;
      if (truck && stopped !== null) {
        const said = new Date(Math.max(...who.map((m) => m.hours?.statement?.asOf.getTime() ?? now)));
        if (await movedSince(db, row.truckId, said, truck)) {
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
      const last = previous?.stops.filter((s) => s.skippedAt === null).at(-1);
      if (last) {
        const [place] = await db
          .select({ lat: facility.lat, lng: facility.lng })
          .from(facility)
          .where(eq(facility.id, last.place.id));
        if (place && place.lat !== null && place.lng !== null) from = { lat: place.lat, lng: place.lng };
      }
    }
    const ctx: Ctx = {
      now,
      mph,
      service,
      coords,
      usual,
      warn: (w) => warn(own ? w : { ...w, about: row }),
    };
    let part: ReturnType<typeof stopsLeft> | null = null;
    try {
      part = stopsLeft(row, truck, from, stopped, ctx);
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
    // Straight on from the trip before with the same drivers, or already
    // moving: no pre-trip. Drivers at rest inspect the truck first.
    const goesOn: boolean =
      i === 0
        ? !!part?.rolling && stopped === null
        : before !== null && !before.inspect && sameCrew(before.who, who);
    before = null;
    if (own) {
      stops = part?.left ?? [];
      refs = part?.refs ?? [];
      rolling = goesOn;
    } else {
      if (part?.left.length) {
        const { result } = runPlan(who, part.left, at, goesOn);
        at = result.finishAt;
        before = { who, inspect: result.inspect };
      }
      after.push({ trip: row, finishAt: at });
    }
    const last = row.stops.filter((s) => s.skippedAt === null).at(-1);
    from = last ? coords.get(last.place.id) : undefined;
  }
  if (target && !refs.length) throw hoursPlan("The trip has no stop left to plan");
  if (options.startAt && (started || after.length)) {
    throw hoursPlan(
      after.length
        ? "The driver has an earlier trip to finish; this one is planned from when that ends"
        : "The trip is under way; it is planned from now, not from startAt",
    );
  }

  const { input, result } = runPlan(crew, stops, at, rolling);
  const verdict: PlanVerdict = result.stops.some((s) => s.lateBy > 0)
    ? "late"
    : warnings.some((w) => UNSURE.has(w.code)) ||
        crew.some((m) => m.assumed) ||
        stops.every((s) => s.due === null)
      ? "unknown"
      : "on_time";
  const free = !started && !after.length && !warnings.some((w) => w.code === "miles_unknown");
  return {
    now,
    zone,
    crew,
    mph,
    after,
    result,
    leave: options.leave !== false && free && verdict !== "late" ? leaveBy(input, horizon) : null,
    verdict,
    warnings,
    refs,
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
    const planned = await planTrip(db, { trip: row }, { now, leave: false });
    if (planned.verdict !== "late" || planned.crew.some((m) => m.assumed)) return [];
    const own = planned.result.stops;
    const first = own.findIndex((s) => s.lateBy > 0);
    const stop = planned.refs[first];
    const lateBy = Math.ceil((own[first]?.lateBy ?? 0) / MINUTE);
    if (!stop) return [];
    const by = lateBy < 60 ? `${lateBy} min` : `${Math.floor(lateBy / 60)} h ${lateBy % 60} min`;
    return [
      `Hours of service: with the hours entered, stop ${stop.position} (${stop.place.name}) would be reached about ${by} late`,
    ];
  } catch (err) {
    if (err instanceof Problem) return [];
    throw err;
  }
}
