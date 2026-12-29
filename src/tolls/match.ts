import { and, eq, inArray, isNotNull, or, type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  TOLL_HOLDS,
  type TollFlag,
  type TollMatch,
  tollAccount,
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

// A day is told in the account's own zone, else the company's.
export async function zonesOf(
  tx: Pick<Tx, "select">,
  company: string,
): Promise<(accountId: string) => string> {
  const rows = await tx.select({ id: tollAccount.id, zone: tollAccount.timezone }).from(tollAccount);
  const zones = new Map(rows.map((r) => [r.id, r.zone]));
  return (id) => zones.get(id) ?? company;
}

// What held at that time. At a moment, the latest to begin; over a whole day,
// only what held all of it.
function heldAt<T>(rows: T[], w: Span, spanOf: (r: T) => Span): T | null {
  const fits = rows.filter((r) => spanOf(r).from <= w.from && spanOf(r).until > w.until);
  return fits.length ? fits.reduce((a, b) => (spanOf(b).from >= spanOf(a).from ? b : a)) : null;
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
          crewSince: trip.crewSince,
        })
        .from(trip)
        .where(and(inArray(trip.truckId, all), isNotNull(trip.dispatchedAt)))
    : [];
  const byTrailer = group(hitches, (h) => h.trailerId);
  const seatsOf = group(seats, (s) => s.truckId);
  const tripsOf = group(trips, (t) => t.truckId);
  return {
    truckOf: (trailerId: string, w: Span) =>
      heldAt(byTrailer.get(trailerId) ?? [], w, (h) => spanOf(h.hookedAt, h.droppedAt))?.truckId ?? null,
    crewOf: (truckId: string, w: Span) => {
      const seated = (seatsOf.get(truckId) ?? [])
        .filter((s) => {
          const span = spanOf(s.seatedAt, s.unseatedAt);
          return span.from <= w.until && span.until > w.from;
        })
        .sort((a, b) => a.seatedAt.getTime() - b.seatedAt.getTime());
      const drivers = new Set(seated.map((s) => s.driverId));
      const moment = w.from === w.until;
      // Over a whole day, the one driver who sat there all of it.
      const alone =
        drivers.size === 1 &&
        seated.some(
          (s) => s.seatedAt.getTime() <= w.from && !(s.unseatedAt && s.unseatedAt.getTime() <= w.until),
        )
          ? (seated[0]?.driverId ?? null)
          : null;
      const under = (tripsOf.get(truckId) ?? []).filter((t) => {
        const span = spanOf(t.dispatchedAt, t.completedAt ?? t.cancelledAt);
        if (span.from > w.until || span.until <= w.from) return false;
        // A trip names its truck and driver of now. From before its last change
        // under way, it is only the trip of a truck its driver sat in.
        const changed = t.crewSince.getTime();
        const sat = t.driverId !== null && drivers.has(t.driverId);
        return changed <= w.from || span.until <= changed || sat || changed - span.from < 60_000;
      });
      const all = under.filter((t) => {
        const span = spanOf(t.dispatchedAt, t.completedAt ?? t.cancelledAt);
        return span.from <= w.from && span.until > w.until;
      });
      const on = moment
        ? all.reduce<(typeof all)[number] | null>(
            (a, b) => (a && (a.dispatchedAt ?? 0) > (b.dispatchedAt ?? 0) ? a : b),
            null,
          )
        : // The day's only trip, when it was one driver's day from end to end.
          under.length === 1 && (alone ? under[0]?.driverId === alone : all.length === 1 && !drivers.size)
          ? (under[0] ?? null)
          : null;
      // Of a team, the trip's first driver; without a trip, whoever sat down first.
      const driverId =
        on?.driverId && (drivers.has(on.driverId) || drivers.size === 0)
          ? on.driverId
          : moment
            ? (seated[0]?.driverId ?? null)
            : alone;
      return { tripId: on?.id ?? null, driverId };
    },
  };
}

// The driver and trip for a vehicle a person named.
export async function crewFor(tx: Pick<Tx, "select">, unit: Unit, charge: ChargeRow, zone: string) {
  const w = whenOf(charge, (await zonesOf(tx, zone))(charge.accountId));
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
  const zoneOf = await zonesOf(tx, zone);
  const seen = rows.map((c) => {
    const w = whenOf(c, zoneOf(c.accountId));
    const tag = c.tagKey ? heldAt(byTag.get(c.tagKey) ?? [], w, (s) => spanOf(s.fromAt, s.untilAt)) : null;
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
    // One who only named the driver or trip did not.
    if (c.matchedBy === "person" && c.flags.includes("wrong_vehicle")) flags.add("wrong_vehicle");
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
  // Judged below, once each charge's vehicle is written.
  for (const r of results) if (r.c.flags.includes("duplicate")) r.flags.add("duplicate");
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
        // What a person found right was this vehicle's, this driver's, with these
        // flags. Another one's has to be looked at again.
        again:
          r.c.review === "ok" &&
          (r.found.truckId !== r.c.truckId ||
            r.found.trailerId !== r.c.trailerId ||
            r.found.driverId !== r.c.driverId ||
            r.found.tripId !== r.c.tripId ||
            TOLL_HOLDS.some((f) => r.flags.has(f) && !r.c.flags.includes(f))),
      })),
    );
    await tx.execute(sql`
      update ${tollCharge} c set truck_id = v.truck, trailer_id = v.trailer, driver_id = v.driver, trip_id = v.trip,
        matched_by = v.by, confirmed = v.confirmed,
        flags = array(select jsonb_array_elements_text(v.flags)), ${unreviewed(sql`v.again`)}
      from jsonb_to_recordset(${json}::jsonb)
        as v(id uuid, truck uuid, trailer uuid, driver uuid, trip uuid, "by" text, confirmed boolean, flags jsonb, again boolean)
      where c.id = v.id`);
  }
  await judgeDoubles(
    tx,
    rows.map((r) => r.occurredOn),
  );
}

const unreviewed = (when: SQL) => sql`review = case when ${when} then null else c.review end,
  reviewed_by = case when ${when} then null else c.reviewed_by end,
  reviewed_at = case when ${when} then null else c.reviewed_at end`;

const DAY = 24 * HOUR;
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY;
const dayOf = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);

// Marks the later of two tolls alike: one tag, plate or vehicle, one plaza and
// amount within ten minutes, or with no times, the same day in two files. Every
// charge of these days is judged, since a change to one may make another a
// double or no longer one. In memory: no index serves "tag or plate or truck".
export async function judgeDoubles(tx: Tx, days: string[]): Promise<void> {
  const wanted = [...new Set(days)].map(dayNumber).sort((a, b) => a - b);
  for (let i = 0; i < wanted.length; ) {
    const first = wanted[i] as number;
    let last = first;
    // A month at a time, days far apart on their own.
    while (i < wanted.length && (wanted[i] as number) <= last + 3 && (wanted[i] as number) - first < 31) {
      last = wanted[i] as number;
      i++;
    }
    await judgeWindow(tx, dayOf(first - 1), dayOf(last + 1));
  }
}

async function judgeWindow(tx: Tx, from: string, to: string): Promise<void> {
  // One an expense counts comes first, so that the one still open is the double.
  // A day more on either side is read, not judged: its own doubles may lie outside.
  const { rows } = await tx.execute<{
    id: string;
    alike: string;
    on: string;
    at: number | null;
    file: string;
    tag: string | null;
    plate: string | null;
    truck: string | null;
    trailer: string | null;
    was: boolean;
    open: boolean;
  }>(sql`
    select id, amount || '|' || lower(coalesce(exit_plaza, '')) || '|' || lower(coalesce(agency, '')) as alike,
      occurred_on::text as on, extract(epoch from occurred_at)::float8 as at, import_id as file, tag_key as tag, plate,
      truck_id as truck, trailer_id as trailer, 'duplicate' = any(flags) as was, ${unbooked} as open
    from ${tollCharge}
    where occurred_on between ${from}::date - 1 and ${to}::date + 1 and kind = 'toll' and amount > 0
    order by open, id`);
  const before = new Map<string, typeof rows>();
  const differ: Array<{ id: string; is: boolean }> = [];
  for (const c of rows) {
    const keys = [
      c.tag && `t${c.tag}`,
      c.plate && `p${plateKeyOf(c.plate)}`,
      c.truck && `u${c.truck}`,
      c.trailer && `r${c.trailer}`,
    ].flatMap((k) => (k ? [`${k}|${c.alike}`] : []));
    let is = false;
    for (const k of keys) {
      const earlier = before.get(k);
      if (!earlier) before.set(k, [c]);
      else {
        is ||= earlier.some((o) =>
          o.at !== null && c.at !== null ? Math.abs(o.at - c.at) <= 600 : o.on === c.on && o.file !== c.file,
        );
        earlier.push(c);
      }
    }
    if (c.open && is !== c.was && c.on >= from && c.on <= to) differ.push({ id: c.id, is });
  }
  for (const part of chunks(differ, 5000)) {
    await tx.execute(sql`
      update ${tollCharge} c set
        flags = case when v."is" then array_append(c.flags, 'duplicate') else array_remove(c.flags, 'duplicate') end,
        ${unreviewed(sql`(v."is" and c.review = 'ok')`)}
      from jsonb_to_recordset(${JSON.stringify(part)}::jsonb) as v(id uuid, "is" boolean)
      where c.id = v.id`);
  }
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
  const settled = new Set<number>();
  for (const r of rows) {
    const one = part[r.i] as Judged;
    if (r.nearest !== null && r.nearest <= NEAR_MILES) one.confirmed = true;
    if (one.confirmed || r.whole) settled.add(r.i);
    if (!r.whole) continue;
    if (r.nearest !== null && r.nearest > FAR_MILES) one.flags.add("truck_elsewhere");
    else if (!one.confirmed && haversineMiles(r.south, r.west, r.north, r.east) < STILL_MILES) {
      one.flags.add("truck_parked");
    }
  }
  // Positions are pruned in time; what they said of this truck stands.
  for (const { i } of asked) {
    const one = part[i] as Judged;
    if (settled.has(i) || one.found.truckId !== one.c.truckId) continue;
    one.confirmed = one.c.confirmed;
    for (const f of ["truck_elsewhere", "truck_parked"] as const)
      if (one.c.flags.includes(f)) one.flags.add(f);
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
