import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or, type SQL, sql } from "drizzle-orm";
import { rosterAt } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { tenantLockPart } from "../db/locks.js";
import { driver, driverHours, type HosDutyStatus, terminal } from "../db/schema/index.js";
import { currentTruckOf } from "../drivers/store.js";
import { writeEvent } from "../events/journal.js";
import { fleetZone } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { countOf, type Listed, nothingListed, type Paging } from "../http/pagination.js";
import { driverUnavailable, Problem } from "../http/problems.js";
import { tenantTunables } from "../tenancy/settings.js";
import { CARRY_LOOKS_BACK, carried } from "./carry.js";
import { type Estimate, leftAt, projectSeen, type Track } from "./parked.js";
import { type Repeated, repeatedRest } from "./repeated.js";
import {
  ACTIVITY_SLACK,
  type Activity,
  CYCLES,
  DRIVE_LIMIT,
  HOUR,
  isResting,
  MINUTE,
  midnights,
  ON_DUTY_USABLE,
  type Projection,
  RESTING_USABLE,
  SPLIT_BERTH,
  type Statement,
} from "./rules.js";
import { tracksOf } from "./track.js";

// Every write to driver_hours, and what is read back from it: the hours each
// driver has now, worked out from the last ones entered. Entries are a log,
// never changed or deleted.

export const HOURS_KIND = "driver_hours" as const;
const FUTURE_SLACK_MS = 15 * MINUTE;
export const OLDEST_MS = 30 * 24 * HOUR;
const LONGEST_REST_MS = 60 * 24 * HOUR;
// The mainland's first and last midnights, for a driver with no home terminal:
// their log may keep any of its days.
const US_ZONES = ["America/New_York", "America/Los_Angeles"];
// A first part this old is no use: the second would have to be under way.
const SPLIT_OLDEST_MS = 48 * HOUR;

export type HoursRow = typeof driverHours.$inferSelect;

export type HoursInput = {
  asOf?: Date | undefined;
  status: HosDutyStatus;
  driveMinutes: number;
  windowMinutes: number;
  cycleMinutes: number;
  breakMinutes?: number | null | undefined;
  restingSince?: Date | null | undefined;
  recapMinutes?: number[] | undefined;
  split?: SplitInput | null | undefined;
  notes?: string | null | undefined;
};

export type SplitInput = {
  endedAt: Date;
  minutes: number;
  sleeper?: boolean | undefined;
  drivenMinutes?: number | null | undefined;
  countedInWindow?: boolean | undefined;
};

// What the shape alone can't say, for hours entered or given to a plan.
// `at` goes before a field's name in what is refused, for hours within a body.
export function checkHours(input: HoursInput, cycleLimit: number, now: Date, at = "") {
  const badInput = (detail: string) => new Problem(400, "validation", "Bad Request", `${at}${detail}`);
  const asOf = input.asOf ?? now;
  if (asOf.getTime() > now.getTime() + FUTURE_SLACK_MS) throw badInput("asOf: must not be in the future");
  if (asOf.getTime() < now.getTime() - OLDEST_MS) throw badInput("asOf: must be within the last 30 days");
  if (input.cycleMinutes * MINUTE > cycleLimit) {
    throw badInput(`cycleMinutes: the carrier's limit is ${cycleLimit / MINUTE} minutes`);
  }
  if (input.restingSince) {
    if (!isResting(input.status)) throw badInput("restingSince: only with status off_duty or sleeper");
    if (input.restingSince > asOf) throw badInput("restingSince: must not be after asOf");
    if (input.restingSince.getTime() < asOf.getTime() - LONGEST_REST_MS) {
      throw badInput("restingSince: at most 60 days before asOf");
    }
  }
  if (input.split) checkSplit(input.split, input, asOf, badInput);
  // Hours come back only from those used: more would plan past the limit.
  const back = (input.recapMinutes ?? []).reduce((sum, m) => sum + m, 0);
  if (back * MINUTE > cycleLimit - input.cycleMinutes * MINUTE) {
    throw badInput("recapMinutes: more comes back than the cycle hours used");
  }
  return asOf;
}

function checkSplit(split: SplitInput, input: HoursInput, asOf: Date, badInput: (detail: string) => Problem) {
  const { endedAt, minutes, sleeper, drivenMinutes } = split;
  const until = input.restingSince ?? asOf;
  if (endedAt > until || (input.restingSince && endedAt >= until)) {
    throw badInput("split.endedAt: must be before asOf, and before the rest under way began");
  }
  if (endedAt.getTime() < asOf.getTime() - SPLIT_OLDEST_MS) {
    throw badInput("split.endedAt: at most 48 hours before asOf");
  }
  if (sleeper && minutes < SPLIT_BERTH / MINUTE) {
    throw badInput("split.sleeper: only for a rest with 420 minutes or more in the berth");
  }
  if (drivenMinutes != null) {
    if (drivenMinutes > DRIVE_LIMIT / MINUTE - input.driveMinutes) {
      throw badInput("split.drivenMinutes: more than the driving time used of the 11 hours");
    }
    if (drivenMinutes * MINUTE > until.getTime() - endedAt.getTime()) {
      throw badInput("split.drivenMinutes: longer than the time since endedAt");
    }
  }
}

// The columns hours are stored in, from what was given.
export const hoursColumns = (input: HoursInput, asOf: Date) => ({
  asOf,
  status: input.status,
  driveMinutes: input.driveMinutes,
  windowMinutes: input.windowMinutes,
  cycleMinutes: input.cycleMinutes,
  breakMinutes: input.breakMinutes ?? null,
  restingSince: input.restingSince ?? null,
  recapMinutes: input.recapMinutes ?? [],
  splitEndedAt: input.split?.endedAt ?? null,
  splitMinutes: input.split?.minutes ?? null,
  splitSleeper: input.split ? (input.split.sleeper ?? false) : null,
  splitDrivenMinutes: input.split?.drivenMinutes ?? null,
  splitCounted: input.split ? (input.split.countedInWindow ?? false) : null,
});

export const statementOf = (
  row: Pick<
    HoursRow,
    | "asOf"
    | "status"
    | "driveMinutes"
    | "windowMinutes"
    | "cycleMinutes"
    | "breakMinutes"
    | "restingSince"
    | "recapMinutes"
    | "splitEndedAt"
    | "splitMinutes"
    | "splitSleeper"
    | "splitDrivenMinutes"
    | "splitCounted"
  >,
): Statement => ({
  asOf: row.asOf.getTime(),
  status: row.status,
  drive: row.driveMinutes * MINUTE,
  window: row.windowMinutes * MINUTE,
  cycle: row.cycleMinutes * MINUTE,
  breakIn: row.breakMinutes === null ? null : row.breakMinutes * MINUTE,
  restingSince: row.restingSince?.getTime() ?? null,
  recap: row.recapMinutes.map((m) => m * MINUTE),
  split:
    row.splitEndedAt === null || row.splitMinutes === null
      ? null
      : {
          endedAt: row.splitEndedAt.getTime(),
          length: row.splitMinutes * MINUTE,
          berth: row.splitSleeper === true,
          driven: row.splitDrivenMinutes === null ? null : row.splitDrivenMinutes * MINUTE,
          counted: row.splitCounted === true,
        },
});

// The drivers a :self caller speaks for: a driver, themselves; a truck
// device, whoever is seated in its truck now.
export async function ownDriverIds(db: Pick<Tx, "select">, p: SignedIn, now = new Date()): Promise<string[]> {
  if (p.kind === "device") return rosterAt(db, p.truckId, now);
  return p.driverProfileId ? [p.driverProfileId] : [];
}

export async function recordHours(
  tx: Tx,
  actor: SignedIn,
  driverId: string,
  input: HoursInput,
  now = new Date(),
  at = "",
): Promise<HoursRow> {
  const { hosCycle } = await tenantTunables(tx);
  const asOf = checkHours(input, CYCLES[hosCycle].limit, now, at);
  const [who] = await tx
    .select({ archivedAt: driver.archivedAt, name: driver.name, zone: terminal.timezone })
    .from(driver)
    .leftJoin(terminal, eq(terminal.id, driver.terminalId))
    .where(eq(driver.id, driverId))
    .for("share", { of: driver });
  if (!who) throw driverUnavailable("No driver has this id");
  if (who.archivedAt) throw driverUnavailable(`Driver ${who.name} is archived`);
  // What this entry leaves out and an earlier one said (src/hos/carry.ts). One
  // entry at a time for a driver, so that one that says "none" is not missed.
  await tx.execute(sql`select pg_advisory_xact_lock(${tenantLockPart(`driver_hours:${driverId}`)})`);
  const before = await tx
    .select()
    .from(driverHours)
    .where(and(eq(driverHours.driverId, driverId), lte(driverHours.asOf, asOf)))
    .orderBy(desc(driverHours.asOf), desc(driverHours.id))
    .limit(CARRY_LOOKS_BACK);
  const zones = who.zone ? [who.zone] : [await fleetZone(tx), ...US_ZONES];
  const kept = carried(before, input, asOf, zones, CYCLES[hosCycle].limit);
  const [row] = await tx
    .insert(driverHours)
    .values({
      driverId,
      ...hoursColumns({ ...input, ...kept }, asOf),
      source:
        actor.kind === "device" ? "device" : actor.driverProfileId === driverId ? DRIVER_KIND : "office",
      notes: input.notes ?? null,
      createdBy: actor.principalId,
    })
    .returning();
  if (!row) throw new Error("recordHours: insert returned no row");
  writeEvent(tx, {
    type: `${HOURS_KIND}.created`,
    entityKind: HOURS_KIND,
    entityId: row.id,
    actor,
    payload: {
      driverId,
      asOf: row.asOf.toISOString(),
      status: row.status,
      driveMinutes: row.driveMinutes,
      windowMinutes: row.windowMinutes,
      cycleMinutes: row.cycleMinutes,
      owners: { driverIds: [driverId], truckId: await currentTruckOf(tx, driverId) },
    },
  });
  return row;
}

// Newest first, by id (the order they were entered).
export async function listHours(
  db: Pick<Tx, "select">,
  q: Paging & { after?: string | undefined; driverId?: string | undefined; only: string[] | "all" },
): Promise<Listed<HoursRow>> {
  if (q.only !== "all" && !q.only.length) return nothingListed(q);
  const filters = and(
    q.only === "all" ? undefined : inArray(driverHours.driverId, q.only),
    q.driverId ? eq(driverHours.driverId, q.driverId) : undefined,
  );
  const rows = await db
    .select()
    .from(driverHours)
    .where(and(filters, q.after ? lt(driverHours.id, q.after) : undefined))
    .orderBy(desc(driverHours.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, driverHours, filters) };
}

// The hours that count for each driver: the latest asOf, then the last entered.
async function latestHours(db: Pick<Tx, "select">, driverIds: string[]): Promise<Map<string, HoursRow>> {
  const out = new Map<string, HoursRow>();
  if (!driverIds.length) return out;
  const newest = sql`${driverHours.id} = (select h.id from driver_hours h
    where h.driver_id = ${driverHours}.driver_id order by h.as_of desc, h.id desc limit 1)`;
  const rows = await db
    .select()
    .from(driverHours)
    .where(and(inArray(driverHours.driverId, driverIds), newest));
  for (const row of rows) out.set(row.driverId, row);
  return out;
}

// The first arrival (past the slack) and departure recorded on each driver's
// trips after they said they were at rest. On a team's trip a stop says
// nothing about a driver at rest when the other one was on duty at the time.
async function activityAfter(
  db: Pick<Tx, "execute">,
  asked: Array<{ driverId: string; since: Date }>,
): Promise<Map<string, Activity>> {
  const out = new Map<string, Activity>();
  if (!asked.length) return out;
  const since = sql.join(
    asked.map((a) => sql`(${a.driverId}::uuid, ${a.since.toISOString()}::timestamptz)`),
    sql`, `,
  );
  const slack = sql.raw(`interval '${ACTIVITY_SLACK / MINUTE} minutes'`);
  const dutyLasts = sql.raw(`interval '${ON_DUTY_USABLE / HOUR} hours'`);
  const against = (at: SQL) => sql`not coalesce((
    select h.status in ('driving', 'on_duty') and h.as_of > ${at} - ${dutyLasts}
    from driver_hours h
    where h.driver_id = case when t.driver_id = d.id then t.co_driver_id else t.driver_id end
      and h.as_of <= ${at} + ${slack}
    order by h.as_of desc, h.id desc limit 1), false)`;
  const arrival = sql`s.actual_arrival`;
  const departure = sql`s.actual_departure`;
  const result = await db.execute(sql`
    select d.id,
           min(${arrival}) filter (where ${arrival} > d.since + ${slack} and ${against(arrival)}) as arrived,
           min(${departure}) filter (where ${departure} > d.since and ${against(departure)}) as departed
    from (values ${since}) as d(id, since)
    join trip t on (t.driver_id = d.id or t.co_driver_id = d.id)
    join trip_stop s on s.trip_id = t.id
      and (${arrival} > d.since + ${slack} or ${departure} > d.since)
    group by d.id`);
  for (const r of result.rows as Array<{ id: string; arrived: Date | null; departed: Date | null }>) {
    const arrived = r.arrived ? new Date(r.arrived).getTime() : Number.POSITIVE_INFINITY;
    const departed = r.departed ? new Date(r.departed).getTime() : Number.POSITIVE_INFINITY;
    out.set(r.id, departed < arrived ? { at: departed, departed: true } : { at: arrived, departed: false });
  }
  return out;
}

// How far back and ahead the days of a plan reach: hours entered stay usable
// a week, a plan starts within two weeks and runs at most thirty days, and
// hours worked come back eight days later.
export const DAYS_BACK = 8;
export const MAX_START_AHEAD = 14 * 24 * HOUR;
export const MAX_PLAN = 30 * 24 * HOUR;
const DAYS_COUNT = DAYS_BACK + 14 + 30 + 10;

export const planDays = (now: number, zone: string) =>
  midnights(now - DAYS_BACK * 24 * HOUR, DAYS_COUNT, zone);

export type DriverHours = {
  driver: { id: string; name: string };
  // The time zone of the driver's home terminal, else the fleet's: its days
  // are what the 60 and 70 hour limits count.
  zone: string;
  days: number[];
  statement: HoursRow | null;
  projection: Projection;
  // What the truck's positions added since the hours were entered; null: nothing.
  estimate: Estimate | null;
  // The rest entered began before driving seen since: it counts from asOf only.
  restBroken: boolean;
};

// The drivers whose latest entry goes on with a rest from an earlier one though
// they drove in between, by the truck's positions, a trip stop or an entry. Asked
// when hours are read, so that positions sent late still count.
async function brokenRests(
  db: Pick<Tx, "select" | "execute">,
  latest: HoursRow[],
  rule: { limit: number; days: number },
  daysFor: (driverId: string) => number[],
  positions: boolean,
  now: number,
): Promise<Set<string>> {
  const out = new Set<string>();
  const suspects: Repeated[] = [];
  const going = latest.flatMap((row) =>
    isResting(row.status) && row.restingSince && row.restingSince < row.asOf
      ? [{ row, began: row.restingSince }]
      : [],
  );
  if (!going.length) return out;
  const before = await db
    .select()
    .from(driverHours)
    .where(
      or(
        ...going.map(({ row, began }) =>
          and(
            eq(driverHours.driverId, row.driverId),
            lt(driverHours.asOf, row.asOf),
            gte(driverHours.asOf, new Date(began.getTime() - MINUTE)),
          ),
        ),
      ),
    )
    .orderBy(desc(driverHours.asOf), desc(driverHours.id));
  for (const { row } of going) {
    const earlier = before.filter((e) => e.driverId === row.driverId);
    const found = repeatedRest(row, earlier, statementOf, rule, daysFor(row.driverId));
    if (found?.worked) out.add(row.driverId);
    else if (found) suspects.push(found);
  }
  if (!suspects.length) return out;
  const activity = await activityAfter(db, suspects);
  const tracks = positions ? await tracksOf(db, suspects, now) : new Map<string, Track>();
  for (const s of suspects) {
    const until = s.until.getTime();
    const stop = activity.get(s.driverId);
    const chunks = tracks.get(s.driverId)?.chunks.filter((c) => c.from < until) ?? [];
    if ((stop && stop.at < until) || leftAt(chunks, s.since.getTime()) !== null) out.add(s.driverId);
  }
  return out;
}

// Each driver's hours now, in the order asked for; an unknown driver is left out.
export async function hoursNow(
  db: Pick<Tx, "select" | "execute">,
  driverIds: string[],
  now: number,
): Promise<DriverHours[]> {
  if (!driverIds.length) return [];
  const { hosCycle, hosFromPositions } = await tenantTunables(db);
  const drivers = await db
    .select({ id: driver.id, name: driver.name, zone: terminal.timezone })
    .from(driver)
    .leftJoin(terminal, eq(terminal.id, driver.terminalId))
    .where(inArray(driver.id, driverIds));
  const latest = await latestHours(db, driverIds);
  const activity = await activityAfter(
    db,
    [...latest.values()]
      .filter((r) => isResting(r.status))
      .map((r) => ({ driverId: r.driverId, since: r.asOf })),
  );
  const fallback = await fleetZone(db);
  const daysOf = new Map<string, number[]>();
  const zoneOf = (id: string) => drivers.find((d) => d.id === id)?.zone ?? fallback;
  const daysFor = (id: string) => {
    const zone = zoneOf(id);
    const days = daysOf.get(zone) ?? planDays(now, zone);
    daysOf.set(zone, days);
    return days;
  };
  const broken = await brokenRests(
    db,
    [...latest.values()].filter((r) => now - r.asOf.getTime() <= RESTING_USABLE),
    CYCLES[hosCycle],
    daysFor,
    hosFromPositions === "on",
    now,
  );
  const tracks =
    hosFromPositions === "on"
      ? await tracksOf(
          db,
          [...latest.values()]
            .filter((r) => r.asOf.getTime() < now && now - r.asOf.getTime() <= RESTING_USABLE)
            .map((r) => ({ driverId: r.driverId, since: r.asOf })),
          now,
        )
      : new Map<string, never>();
  const out: DriverHours[] = [];
  for (const id of driverIds) {
    const d = drivers.find((x) => x.id === id);
    if (!d) continue;
    const zone = zoneOf(id);
    const days = daysFor(id);
    const row = latest.get(id) ?? null;
    const restBroken = broken.has(id);
    const statement = row ? statementOf(restBroken ? { ...row, restingSince: null } : row) : null;
    out.push({
      driver: { id: d.id, name: d.name },
      zone,
      days,
      statement: row,
      restBroken,
      ...projectSeen(
        statement,
        activity.get(id) ?? null,
        tracks.get(id) ?? null,
        now,
        CYCLES[hosCycle],
        days,
      ),
    });
  }
  return out;
}

// Active drivers a page at a time, by id.
export async function activeDriverIds(
  db: Pick<Tx, "select">,
  q: Paging & { after?: string | undefined; only: string[] | "all" },
): Promise<Listed<string>> {
  if (q.only !== "all" && !q.only.length) return nothingListed(q);
  const filters = and(isNull(driver.archivedAt), q.only === "all" ? undefined : inArray(driver.id, q.only));
  const rows = await db
    .select({ id: driver.id })
    .from(driver)
    .where(and(filters, q.after ? sql`${driver.id} > ${q.after}` : undefined))
    .orderBy(asc(driver.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: rows.map((r) => r.id), total: await countOf(db, q, driver, filters) };
}
