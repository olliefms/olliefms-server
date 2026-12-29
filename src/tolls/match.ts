import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  type TollFlag,
  type TollMatch,
  tollCharge,
  tollTag,
  tollTagSpan,
  trailer,
  trailerHitch,
  trip,
  truck,
  truckSeat,
} from "../db/schema/index.js";
import { midnight } from "../fleet/days.js";
import { haversineMiles } from "../ifta/distance.js";
import { plateKeyOf } from "./csv.js";

// Whose a toll is (decisions TL5 to TL7): its tag, plate or unit number names
// the vehicle, the roster and the trips then name the driver and the trip, and
// the truck's own positions say whether it can have been there.

export type ChargeRow = typeof tollCharge.$inferSelect;
type Span = { from: number; until: number };
type Unit = { truckId: string | null; trailerId: string | null };
export type Found = {
  truckId: string | null;
  trailerId: string | null;
  driverId: string | null;
  tripId: string | null;
  matchedBy: TollMatch | null;
};

const HOUR = 3_600_000;
const FOREVER = 8.64e15;
const chunks = <T>(xs: T[], n: number): T[][] =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

// When a charge was: a moment, or the whole day when its file gave no time.
export const whenOf = (c: Pick<ChargeRow, "occurredAt" | "occurredOn">, zone: string): Span => {
  if (c.occurredAt) return { from: c.occurredAt.getTime(), until: c.occurredAt.getTime() };
  return { from: midnight(c.occurredOn, zone), until: midnight(c.occurredOn, zone, 1) - 1 };
};

// What held at that time. At a moment, the latest to begin; over a whole day,
// only when it is one and the same all day.
function heldAt<T>(rows: T[], w: Span, spanOf: (r: T) => Span, key: (r: T) => string): T | null {
  const fits = rows.filter((r) => spanOf(r).from <= w.until && spanOf(r).until > w.from);
  if (!fits.length) return null;
  if (w.from === w.until) return fits.reduce((a, b) => (spanOf(b).from >= spanOf(a).from ? b : a));
  return new Set(fits.map(key)).size === 1 ? (fits[0] as T) : null;
}
const spanOf = (from: Date | null, until: Date | null): Span => ({
  from: from?.getTime() ?? -FOREVER,
  until: until?.getTime() ?? FOREVER,
});
const group = <T>(rows: T[], key: (r: T) => string | null): Map<string, T[]> => {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    if (k === null) continue;
    const have = out.get(k);
    if (have) have.push(r);
    else out.set(k, [r]);
  }
  return out;
};

// The driver and trip of a truck at a time, and the truck a trailer was behind.
async function historyOf(tx: Pick<Tx, "select">, truckIds: string[], trailerIds: string[]) {
  const hitches = trailerIds.length
    ? await tx.select().from(trailerHitch).where(inArray(trailerHitch.trailerId, trailerIds))
    : [];
  const all = [...new Set([...truckIds, ...hitches.map((h) => h.truckId)])];
  const seats = all.length ? await tx.select().from(truckSeat).where(inArray(truckSeat.truckId, all)) : [];
  const trips = all.length
    ? await tx
        .select({
          id: trip.id,
          truckId: trip.truckId,
          driverId: trip.driverId,
          dispatchedAt: trip.dispatchedAt,
          completedAt: trip.completedAt,
          cancelledAt: trip.cancelledAt,
        })
        .from(trip)
        .where(and(inArray(trip.truckId, all), isNotNull(trip.dispatchedAt)))
    : [];
  const byTrailer = group(hitches, (h) => h.trailerId);
  const seatsOf = group(seats, (s) => s.truckId);
  const tripsOf = group(trips, (t) => t.truckId);
  return {
    truckOf: (trailerId: string, w: Span) =>
      heldAt(
        byTrailer.get(trailerId) ?? [],
        w,
        (h) => spanOf(h.hookedAt, h.droppedAt),
        (h) => h.truckId,
      )?.truckId ?? null,
    crewOf: (truckId: string, w: Span) => {
      const on = heldAt(
        tripsOf.get(truckId) ?? [],
        w,
        (t) => spanOf(t.dispatchedAt, t.completedAt ?? t.cancelledAt),
        (t) => t.id,
      );
      const seated = (seatsOf.get(truckId) ?? []).filter((s) => {
        const span = spanOf(s.seatedAt, s.unseatedAt);
        return span.from <= w.until && span.until > w.from;
      });
      const drivers = new Set(seated.map((s) => s.driverId));
      // Of a team, the trip's first driver; without a trip, whoever sat down first.
      const driverId =
        on?.driverId && (drivers.has(on.driverId) || drivers.size === 0)
          ? on.driverId
          : w.from === w.until || drivers.size === 1
            ? (seated.sort((a, b) => a.seatedAt.getTime() - b.seatedAt.getTime())[0]?.driverId ?? null)
            : null;
      return { tripId: on?.id ?? null, driverId };
    },
  };
}

// The driver and trip for a vehicle a person named.
export async function crewFor(tx: Pick<Tx, "select">, unit: Unit, charge: ChargeRow, zone: string) {
  const w = whenOf(charge, zone);
  const h = await historyOf(tx, unit.truckId ? [unit.truckId] : [], unit.trailerId ? [unit.trailerId] : []);
  const truckId = unit.truckId ?? (unit.trailerId ? h.truckOf(unit.trailerId, w) : null);
  return { truckId, ...(truckId ? h.crewOf(truckId, w) : { tripId: null, driverId: null }) };
}

const unitKey = (s: string) => s.trim().toLowerCase();
const same = (a: Unit, b: Unit) =>
  // A truck and a trailer are not at odds: a tag on one, the plate of the other.
  (a.truckId === null || b.truckId === null || a.truckId === b.truckId) &&
  (a.trailerId === null || b.trailerId === null || a.trailerId === b.trailerId);

// Works out whose these charges are and what looks wrong with them, and writes
// it. A vehicle a person named stays; its flags are still judged. Charges an
// expense counts are not to be passed here.
export async function matchCharges(tx: Tx, ids: string[], zone: string): Promise<void> {
  if (!ids.length) return;
  const rows: ChargeRow[] = [];
  for (const part of chunks(ids, 2000)) {
    rows.push(...(await tx.select().from(tollCharge).where(inArray(tollCharge.id, part))));
  }
  const spans = await tx
    .select({
      key: tollTag.tagKey,
      truckId: tollTagSpan.truckId,
      trailerId: tollTagSpan.trailerId,
      fromAt: tollTagSpan.fromAt,
      untilAt: tollTagSpan.untilAt,
    })
    .from(tollTagSpan)
    .innerJoin(tollTag, eq(tollTag.id, tollTagSpan.tagId));
  const columns = (t: typeof truck | typeof trailer) => ({
    id: t.id,
    unitNumber: t.unitNumber,
    plate: t.plate,
    plateState: t.plateState,
    archivedAt: t.archivedAt,
  });
  const trucks = await tx.select(columns(truck)).from(truck);
  const trailers = await tx.select(columns(trailer)).from(trailer);
  const units = [
    ...trucks.map((t) => ({ ...t, truckId: t.id, trailerId: null })),
    ...trailers.map((t) => ({ ...t, truckId: null, trailerId: t.id })),
  ];
  const byTag = group(spans, (s) => s.key);
  const byPlate = group(units, (u) => (u.plate ? plateKeyOf(u.plate) : null));
  const byUnit = group(units, (u) => unitKey(u.unitNumber));
  // One vehicle or none: a number two share says nothing, unless one is still in use.
  const only = <T extends { archivedAt: Date | null }>(xs: T[]): T | null => {
    if (xs.length === 1) return xs[0] as T;
    const active = xs.filter((x) => x.archivedAt === null);
    return active.length === 1 ? (active[0] as T) : null;
  };
  const seen = rows.map((c) => {
    const w = whenOf(c, zone);
    const tag = c.tagKey
      ? heldAt(
          byTag.get(c.tagKey) ?? [],
          w,
          (s) => spanOf(s.fromAt, s.untilAt),
          (s) => `${s.truckId}${s.trailerId}`,
        )
      : null;
    const plate = c.plate
      ? only(
          (byPlate.get(plateKeyOf(c.plate)) ?? []).filter(
            (u) => !c.plateState || !u.plateState || u.plateState === c.plateState,
          ),
        )
      : null;
    const unit = c.unitNumber ? only(byUnit.get(unitKey(c.unitNumber)) ?? []) : null;
    const named = (
      [
        ["tag", tag],
        ["plate", plate],
        ["unit", unit],
      ] as const
    ).flatMap(([by, u]) => (u ? [{ by, unit: { truckId: u.truckId, trailerId: u.trailerId } }] : []));
    return { c, w, named };
  });
  const wanted = seen.flatMap((s) =>
    s.c.matchedBy === "person"
      ? [{ truckId: s.c.truckId, trailerId: s.c.trailerId }]
      : s.named.map((n) => n.unit),
  );
  const present = (xs: Array<string | null>) => [...new Set(xs.filter((x): x is string => x !== null))];
  const history = await historyOf(
    tx,
    present(wanted.map((u) => u.truckId)),
    present(wanted.map((u) => u.trailerId)),
  );
  const results = seen.map(({ c, w, named }) => {
    let found: Found;
    if (c.matchedBy === "person") {
      found = {
        truckId: c.truckId,
        trailerId: c.trailerId,
        driverId: c.driverId,
        tripId: c.tripId,
        matchedBy: "person",
      };
    } else {
      const first = named[0];
      const trailerId = first?.unit.trailerId ?? null;
      const truckId = first?.unit.truckId ?? (trailerId ? history.truckOf(trailerId, w) : null);
      const crew = truckId ? history.crewOf(truckId, w) : { tripId: null, driverId: null };
      found = { truckId, trailerId, ...crew, matchedBy: first?.by ?? null };
    }
    const flags = new Set<TollFlag>();
    const chosen = { truckId: found.truckId, trailerId: found.trailerId };
    // A person who named the vehicle settled what the numbers disagree on.
    if (c.matchedBy !== "person" && named.some((n) => !same(n.unit, named[0]?.unit ?? chosen))) {
      flags.add("wrong_vehicle");
    }
    // Billed by plate though a tag was in that vehicle at the time.
    if (!c.tagKey && c.plate && c.kind === "toll" && Number(c.amount) > 0) {
      const own = spans.filter(
        (s) =>
          ((s.truckId !== null && s.truckId === found.truckId) ||
            (s.trailerId !== null && s.trailerId === found.trailerId)) &&
          spanOf(s.fromAt, s.untilAt).from <= w.from &&
          spanOf(s.fromAt, s.untilAt).until > w.until,
      );
      if (own.length) flags.add("billed_by_plate");
    }
    return { c, found, flags, confirmed: false };
  });
  for (const part of chunks(results, 500)) await judgeByPositions(tx, part);
  const doubles = new Set<string>();
  for (const part of chunks(ids, 2000)) {
    for (const id of await doublesAmong(tx, part)) doubles.add(id);
  }
  for (const r of results) if (doubles.has(r.c.id)) r.flags.add("duplicate");
  for (const part of chunks(results, 1000)) {
    const json = JSON.stringify(
      part.map((r) => ({
        id: r.c.id,
        truck: r.found.truckId,
        trailer: r.found.trailerId,
        driver: r.found.driverId,
        trip: r.found.tripId,
        by: r.found.matchedBy,
        confirmed: r.confirmed,
        flags: [...r.flags],
      })),
    );
    await tx.execute(sql`
      update ${tollCharge} c set truck_id = v.truck, trailer_id = v.trailer, driver_id = v.driver, trip_id = v.trip,
        matched_by = v.by, confirmed = v.confirmed,
        flags = array(select jsonb_array_elements_text(v.flags))
      from jsonb_to_recordset(${json}::jsonb)
        as v(id uuid, truck uuid, trailer uuid, driver uuid, trip uuid, "by" text, confirmed boolean, flags jsonb)
      where c.id = v.id`);
  }
}

// The later of two tolls alike: one vehicle, plaza and amount within ten
// minutes, or with no times, the same day in two files.
async function doublesAmong(tx: Pick<Tx, "execute">, ids: string[]): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    select c.id from ${tollCharge} c
    where c.id = any(${sql.param(ids)}::uuid[]) and c.kind = 'toll' and c.amount > 0 and exists (
      select 1 from ${tollCharge} o
      where o.id < c.id and o.kind = 'toll' and o.amount = c.amount
        and o.occurred_on between c.occurred_on - 1 and c.occurred_on + 1
        and lower(coalesce(o.exit_plaza, '')) = lower(coalesce(c.exit_plaza, ''))
        and lower(coalesce(o.agency, '')) = lower(coalesce(c.agency, ''))
        and (o.tag_key = c.tag_key or upper(o.plate) = upper(c.plate) or o.truck_id = c.truck_id)
        and case when o.occurred_at is not null and c.occurred_at is not null
          then abs(extract(epoch from o.occurred_at - c.occurred_at)) <= 600
          else o.occurred_on = c.occurred_on and o.import_id <> c.import_id end)`);
  return rows.map((r) => r.id);
}

// A statement's clock may be the plaza's rather than the one the account was
// told, up to a few hours off, so positions are read this long either side.
const AROUND_MS = 3 * HOUR;
// Longer than this without a position, and the truck may have been anywhere.
const BLIND_MS = 45 * 60_000;
const NEAR_MILES = 5;
const FAR_MILES = 25;
const STILL_MILES = 1;

type Judged = { c: ChargeRow; found: Found; flags: Set<TollFlag>; confirmed: boolean };

async function judgeByPositions(tx: Pick<Tx, "execute">, part: Judged[]): Promise<void> {
  const asked = part.flatMap((r, i) =>
    r.c.kind === "toll" && r.c.occurredAt && r.found.truckId
      ? [{ i, truck: r.found.truckId, at: r.c.occurredAt.toISOString(), lat: r.c.lat, lng: r.c.lng }]
      : [],
  );
  if (!asked.length) return;
  const { rows } = await tx.execute<{
    i: number;
    south: number;
    north: number;
    west: number;
    east: number;
    nearest: number | null;
    whole: boolean;
  }>(sql`
    select v.i, p.south, p.north, p.west, p.east, p.nearest,
      p.first <= v.at - ${AROUND_MS - BLIND_MS} * interval '1 millisecond'
        and p.last >= v.at + ${AROUND_MS - BLIND_MS} * interval '1 millisecond'
        and p.gap <= ${BLIND_MS} * interval '1 millisecond' as whole
    from jsonb_to_recordset(${JSON.stringify(asked)}::jsonb)
      as v(i int, truck uuid, at timestamptz, lat float8, lng float8)
    cross join lateral (
      select min(q.lat) as south, max(q.lat) as north, min(q.lng) as west, max(q.lng) as east,
        min(q.recorded_at) as first, max(q.recorded_at) as last,
        coalesce(max(q.gap), interval '0') as gap,
        -- least() skips nulls, so a toll without coordinates is left out by hand
        min(case when v.lat is not null and v.lng is not null then 3958.8 * 2 * asin(least(1, sqrt(power(sin(radians(q.lat - v.lat) / 2), 2)
          + cos(radians(v.lat)) * cos(radians(q.lat)) * power(sin(radians(q.lng - v.lng) / 2), 2)))) end) as nearest
      from (select s.lat, s.lng, s.recorded_at,
          s.recorded_at - lag(s.recorded_at) over (order by s.recorded_at) as gap
        from position s where s.truck_id = v.truck
          and s.recorded_at between v.at - ${AROUND_MS} * interval '1 millisecond'
            and v.at + ${AROUND_MS} * interval '1 millisecond') q
    ) p
    where p.south is not null`);
  for (const r of rows) {
    const one = part[r.i] as Judged;
    if (r.nearest !== null && r.nearest <= NEAR_MILES) one.confirmed = true;
    if (!r.whole) continue;
    if (r.nearest !== null && r.nearest > FAR_MILES) one.flags.add("truck_elsewhere");
    else if (!one.confirmed && haversineMiles(r.south, r.west, r.north, r.east) < STILL_MILES) {
      one.flags.add("truck_parked");
    }
  }
}

// Charges no live expense counts: the ones that may still be matched again.
export const unbooked = sql`not exists (select 1 from expense x where x.id = ${tollCharge}.expense_id
  and x.voided_at is null)`;

// The unbooked charges a change to a tag or a vehicle may concern.
export async function chargesOfTags(
  tx: Pick<Tx, "select">,
  keys: string[],
  units: Unit[],
): Promise<string[]> {
  const trucks = units.flatMap((u) => (u.truckId ? [u.truckId] : []));
  const trailers = units.flatMap((u) => (u.trailerId ? [u.trailerId] : []));
  const rows = await tx
    .select({ id: tollCharge.id })
    .from(tollCharge)
    .where(
      and(
        unbooked,
        or(
          inArray(tollCharge.tagKey, keys),
          trucks.length ? inArray(tollCharge.truckId, trucks) : undefined,
          trailers.length ? inArray(tollCharge.trailerId, trailers) : undefined,
        ),
      ),
    );
  return rows.map((r) => r.id);
}
