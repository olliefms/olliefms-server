import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  complianceRecord,
  complianceSchedule,
  customer,
  driver,
  trailer,
  truck,
} from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { complianceState } from "../http/problems.js";
import { badInput } from "./links.js";
import { COMPLIANCE_KIND, checkHolder, type Holder, holderLabel, holderOf } from "./store.js";

// The units and drivers an insurance policy lists (PI16). An entry is in
// force from addedOn through the day before removedOn; a removal keeps the
// entry as history. Renewing a policy carries its live entries over.

export type ScheduleRow = typeof complianceSchedule.$inferSelect;
export type ScheduleEntry = {
  id: string;
  recordId: string;
  holder: Holder;
  statedValue: number | null;
  addedOn: string;
  removedOn: string | null;
  createdBy: string;
  createdAt: Date;
};

export type ScheduleInput = {
  truckId?: string | undefined;
  trailerId?: string | undefined;
  driverId?: string | undefined;
  statedValue?: number | null | undefined;
  addedOn?: string | undefined;
};

const selectEntries = (db: Pick<Tx, "select">) =>
  db
    .select({ row: complianceSchedule, holderLabel })
    .from(complianceSchedule)
    .leftJoin(truck, eq(truck.id, complianceSchedule.truckId))
    .leftJoin(trailer, eq(trailer.id, complianceSchedule.trailerId))
    .leftJoin(driver, eq(driver.id, complianceSchedule.driverId))
    // Never one: the shared label names a carrier too.
    .leftJoin(customer, sql`false`);

const entryOf = ({ row, holderLabel: label }: { row: ScheduleRow; holderLabel: string }): ScheduleEntry => ({
  id: row.id,
  recordId: row.recordId,
  holder: { ...holderOf(row), label },
  statedValue: row.statedValue === null ? null : Number(row.statedValue),
  addedOn: row.addedOn,
  removedOn: row.removedOn,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
});

// In force on `day`: added on or before it, not removed by then.
export const onScheduleSql = (day: string) =>
  and(
    lte(complianceSchedule.addedOn, day),
    or(isNull(complianceSchedule.removedOn), sql`${complianceSchedule.removedOn} > ${day}::date`),
  );

// The policy's entries, oldest first; with `on`, only those in force that day.
export async function listSchedule(db: Pick<Tx, "select">, recordId: string, on?: string) {
  const rows = await selectEntries(db)
    .where(and(eq(complianceSchedule.recordId, recordId), on ? onScheduleSql(on) : undefined))
    .orderBy(asc(complianceSchedule.addedOn), asc(complianceSchedule.id));
  return rows.map(entryOf);
}

async function lockPolicy(tx: Tx, recordId: string) {
  const [row] = await tx
    .select()
    .from(complianceRecord)
    .where(eq(complianceRecord.id, recordId))
    .for("update");
  return row;
}

const scheduleEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "scheduled" | "unscheduled",
  recordId: string,
  entry: ScheduleEntry,
) =>
  writeEvent(tx, {
    type: `${COMPLIANCE_KIND}.${type}`,
    entityKind: COMPLIANCE_KIND,
    entityId: recordId,
    actor,
    payload: {
      entryId: entry.id,
      holder: entry.holder.kind,
      holderId: entry.holder.id,
      statedValue: entry.statedValue,
      addedOn: entry.addedOn,
      removedOn: entry.removedOn,
    },
  });

// Lists a unit or driver on a live policy that keeps that kind of schedule.
export async function addToSchedule(
  tx: Tx,
  actor: SignedIn,
  recordId: string,
  input: ScheduleInput,
  today: string,
): Promise<ScheduleEntry | undefined> {
  const policy = await lockPolicy(tx, recordId);
  if (!policy) return undefined;
  const named = [input.truckId, input.trailerId, input.driverId].filter((v) => v !== undefined);
  if (named.length !== 1) throw badInput("truckId", "name one of truckId, trailerId and driverId");
  const holder = holderOf({
    truckId: input.truckId ?? null,
    trailerId: input.trailerId ?? null,
    driverId: input.driverId ?? null,
  });
  if (policy.kind !== "insurance") throw complianceState("Only an insurance policy has a schedule");
  if (policy.archivedAt) throw complianceState("The policy is archived; restore it first");
  const forDrivers = holder.kind === DRIVER_KIND;
  if (forDrivers ? !policy.schedulesDrivers : !policy.schedulesUnits) {
    throw complianceState(
      `This policy keeps no schedule of ${forDrivers ? "drivers" : "units"}; set ${forDrivers ? "schedulesDrivers" : "schedulesUnits"} first`,
    );
  }
  if (holderOf(policy).kind !== "company") {
    throw complianceState("Only a company policy keeps a schedule");
  }
  if (forDrivers && input.statedValue != null) throw badInput("statedValue", "a driver has no stated value");
  await checkHolder(tx, holder);
  const addedOn = input.addedOn ?? today;
  // One entry at a time: none still listed on or after addedOn.
  const [overlap] = await tx
    .select({ id: complianceSchedule.id, removedOn: complianceSchedule.removedOn })
    .from(complianceSchedule)
    .where(
      and(
        eq(complianceSchedule.recordId, recordId),
        sql`coalesce(${complianceSchedule.truckId}, ${complianceSchedule.trailerId}, ${complianceSchedule.driverId}) = ${holder.id}::uuid`,
        or(isNull(complianceSchedule.removedOn), sql`${complianceSchedule.removedOn} > ${addedOn}::date`),
      ),
    )
    .limit(1);
  if (overlap) {
    throw complianceState(
      overlap.removedOn
        ? `Already on this policy's schedule until ${overlap.removedOn}; add it from then`
        : "Already on this policy's schedule; remove the entry first",
    );
  }
  let created: ScheduleRow | undefined;
  try {
    [created] = await tx
      .insert(complianceSchedule)
      .values({
        recordId,
        truckId: input.truckId ?? null,
        trailerId: input.trailerId ?? null,
        driverId: input.driverId ?? null,
        statedValue:
          input.statedValue === undefined || input.statedValue === null ? null : input.statedValue.toFixed(2),
        addedOn,
        createdBy: actor.principalId,
      })
      .returning();
  } catch (e) {
    const pg = pgErrorOf(e);
    if (pg.code === UNIQUE_VIOLATION && pg.constraint === "compliance_schedule_once") {
      throw complianceState("Already on this policy's schedule; remove the entry first");
    }
    throw e;
  }
  if (!created) throw new Error("addToSchedule: insert returned no row");
  const [entry] = (await selectEntries(tx).where(eq(complianceSchedule.id, created.id))).map(entryOf);
  scheduleEvent(tx, actor, "scheduled", recordId, entry as ScheduleEntry);
  return entry;
}

// Takes an entry off the schedule from `removedOn`. Removed on the day it
// was added, it was never in force, and goes.
export async function removeFromSchedule(
  tx: Tx,
  actor: SignedIn,
  recordId: string,
  entryId: string,
  removedOn: string,
): Promise<ScheduleEntry | undefined> {
  const policy = await lockPolicy(tx, recordId);
  if (!policy) return undefined;
  const [found] = (
    await selectEntries(tx).where(
      and(eq(complianceSchedule.id, entryId), eq(complianceSchedule.recordId, recordId)),
    )
  ).map(entryOf);
  if (!found) return undefined;
  if (found.removedOn !== null) throw complianceState(`Already removed on ${found.removedOn}`);
  if (removedOn < found.addedOn)
    throw badInput("removedOn", `must be on or after addedOn (${found.addedOn})`);
  if (removedOn === found.addedOn) {
    await tx.delete(complianceSchedule).where(eq(complianceSchedule.id, entryId));
  } else {
    await tx.update(complianceSchedule).set({ removedOn }).where(eq(complianceSchedule.id, entryId));
  }
  const entry = { ...found, removedOn };
  scheduleEvent(tx, actor, "unscheduled", recordId, entry);
  return entry;
}

// Of these policies, the holders each lists from `day` through `until`.
export async function listedOn(
  db: Pick<Tx, "select">,
  recordIds: string[],
  day: string,
  until = day,
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!recordIds.length) return out;
  const rows = await db
    .select({
      recordId: complianceSchedule.recordId,
      holderId: sql<string>`coalesce(${complianceSchedule.truckId}, ${complianceSchedule.trailerId}, ${complianceSchedule.driverId})`,
    })
    .from(complianceSchedule)
    .where(
      and(
        inArray(complianceSchedule.recordId, recordIds),
        lte(complianceSchedule.addedOn, day),
        or(isNull(complianceSchedule.removedOn), sql`${complianceSchedule.removedOn} > ${until}::date`),
      ),
    );
  for (const r of rows) {
    const set = out.get(r.recordId) ?? new Set<string>();
    set.add(r.holderId);
    out.set(r.recordId, set);
  }
  return out;
}
