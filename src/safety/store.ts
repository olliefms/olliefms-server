import { and, asc, desc, eq, gte, inArray, isNull, lt, lte } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type DriverMeasure,
  document,
  driver,
  driverMeasure,
  driverSafetyRecord,
  SAFETY_FINDINGS,
  type SafetyFinding,
  type SafetyKind,
  trip,
  truck,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { countOf, type Paging } from "../http/pagination.js";
import { Problem } from "../http/problems.js";

// The driver safety record (docs/design/bonuses.md, BN7), and the monthly
// measures other systems keep (BN8).

export const SAFETY_RECORD_KIND = "safety_record";
export const DRIVER_MEASURE_KIND = "driver_measure";
export type SafetyRow = typeof driverSafetyRecord.$inferSelect;
export type MeasureRow = typeof driverMeasure.$inferSelect;

const badInput = (path: string, message: string) =>
  new Problem(400, "validation", "Bad Request", `${path}: ${message}`, { errors: [{ path, message }] });

type Links = {
  tripId?: string | null | undefined;
  truckId?: string | null | undefined;
  documentId?: string | null | undefined;
};
export type SafetyInput = Links & {
  driverId: string;
  kind: SafetyKind;
  occurredOn: string;
  finding?: SafetyFinding | null | undefined;
  level?: number | null | undefined;
  description?: string | null | undefined;
  reference?: string | null | undefined;
};
export type SafetyPatch = Omit<SafetyInput, "driverId" | "kind" | "occurredOn"> & {
  occurredOn?: string | undefined;
};

async function check(tx: Tx, row: SafetyInput) {
  const [who] = await tx.select({ id: driver.id }).from(driver).where(eq(driver.id, row.driverId));
  if (!who) throw badInput("driverId", "no such driver");
  // A day of grace: today where the driver is may be tomorrow in UTC.
  if (Date.parse(row.occurredOn) > Date.now() + 86_400_000) throw badInput("occurredOn", "is in the future");
  const fits: readonly string[] = SAFETY_FINDINGS[row.kind];
  if (row.finding && !fits.includes(row.finding))
    throw badInput("finding", `must be ${fits.join(" or ")} for this kind`);
  if (row.level && row.kind !== "roadside_inspection")
    throw badInput("level", "only a roadside inspection has a level");
  if (row.tripId) {
    const [t] = await tx.select({ id: trip.id }).from(trip).where(eq(trip.id, row.tripId));
    if (!t) throw badInput("tripId", "no such trip");
  }
  if (row.truckId) {
    const [t] = await tx.select({ id: truck.id }).from(truck).where(eq(truck.id, row.truckId));
    if (!t) throw badInput("truckId", "no such truck");
  }
  if (row.documentId) {
    const [d] = await tx
      .select({ id: document.id })
      .from(document)
      .where(and(eq(document.id, row.documentId), isNull(document.archivedAt)));
    if (!d) throw badInput("documentId", "no such document");
  }
}

const event = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated",
  row: SafetyRow,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, {
    type: `${SAFETY_RECORD_KIND}.${type}`,
    entityKind: SAFETY_RECORD_KIND,
    entityId: row.id,
    actor,
    payload: { ...payload, driverId: row.driverId },
  });

export async function createSafetyRecord(tx: Tx, actor: SignedIn, input: SafetyInput): Promise<SafetyRow> {
  await check(tx, input);
  const [row] = (await tx
    .insert(driverSafetyRecord)
    .values({
      driverId: input.driverId,
      kind: input.kind,
      occurredOn: input.occurredOn,
      finding: input.finding ?? null,
      level: input.level ?? null,
      description: input.description ?? null,
      reference: input.reference ?? null,
      tripId: input.tripId ?? null,
      truckId: input.truckId ?? null,
      documentId: input.documentId ?? null,
      createdBy: actor.principalId,
    })
    .returning()) as [SafetyRow];
  event(tx, actor, "created", row, { kind: row.kind });
  return row;
}

const lock = async (tx: Tx, id: string) =>
  (await tx.select().from(driverSafetyRecord).where(eq(driverSafetyRecord.id, id)).for("update"))[0];
const voided = () => new Problem(409, "safety-record-void", "Conflict", "A voided record doesn't change");

export async function updateSafetyRecord(tx: Tx, actor: SignedIn, id: string, patch: SafetyPatch) {
  const before = await lock(tx, id);
  if (!before) return undefined;
  if (before.voidedAt) throw voided();
  const set: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(patch))
    if (v !== undefined && v !== before[key as keyof SafetyRow]) set[key] = v;
  const changed = Object.keys(set);
  if (!changed.length) return before;
  // Only what is new is looked up: an old document may be archived since.
  const next = { ...before, ...set } as SafetyRow;
  await check(tx, {
    ...next,
    tripId: set.tripId as string | null | undefined,
    truckId: set.truckId as string | null | undefined,
    documentId: set.documentId as string | null | undefined,
  });
  const [row] = (await tx
    .update(driverSafetyRecord)
    .set(set)
    .where(eq(driverSafetyRecord.id, id))
    .returning()) as [SafetyRow];
  event(tx, actor, "updated", row, changePayload(SAFETY_RECORD_KIND, before, row, changed));
  return row;
}

export async function voidSafetyRecord(tx: Tx, actor: SignedIn, id: string, reason: string) {
  const before = await lock(tx, id);
  if (!before) return undefined;
  if (before.voidedAt) throw voided();
  const [row] = (await tx
    .update(driverSafetyRecord)
    .set({ voidedAt: new Date(), voidedBy: actor.principalId, voidReason: reason })
    .where(eq(driverSafetyRecord.id, id))
    .returning()) as [SafetyRow];
  event(tx, actor, "updated", row, { changed: ["voided"], reason });
  return row;
}

export const findSafetyRecord = async (db: Pick<Tx, "select">, id: string) =>
  (await db.select().from(driverSafetyRecord).where(eq(driverSafetyRecord.id, id)))[0];

export type SafetyQuery = Paging & {
  after?: string | undefined;
  driverId?: string | undefined;
  kind?: SafetyKind | undefined;
  from?: string | undefined;
  to?: string | undefined;
  // Only those nobody decided yet.
  undecided?: boolean | undefined;
};
export async function listSafetyRecords(db: Pick<Tx, "select">, q: SafetyQuery) {
  const t = driverSafetyRecord;
  const filters = and(
    q.driverId ? eq(t.driverId, q.driverId) : undefined,
    q.kind ? eq(t.kind, q.kind) : undefined,
    q.from ? gte(t.occurredOn, q.from) : undefined,
    q.to ? lte(t.occurredOn, q.to) : undefined,
    q.undecided ? and(isNull(t.finding), isNull(t.voidedAt)) : undefined,
  );
  const rows = await db
    .select()
    .from(t)
    .where(and(filters, q.after ? lt(t.id, q.after) : undefined))
    .orderBy(desc(t.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, t, filters) };
}

// ---- monthly measures ----

export type MeasureInput = { driverId: string; measure: DriverMeasure; value: number | null };

export const listMeasures = (db: Pick<Tx, "select">, q: { month: string; driverId?: string | undefined }) =>
  db
    .select()
    .from(driverMeasure)
    .where(
      and(eq(driverMeasure.month, q.month), q.driverId ? eq(driverMeasure.driverId, q.driverId) : undefined),
    )
    .orderBy(asc(driverMeasure.driverId), asc(driverMeasure.measure));

// Sets these values of a month and leaves the others; null takes one away.
export async function putMeasures(tx: Tx, actor: SignedIn, month: string, items: MeasureInput[]) {
  if (Date.parse(month) > Date.now() + 86_400_000) throw badInput("month", "is in the future");
  const ids = [...new Set(items.map((i) => i.driverId))].sort();
  // In one order, so that two writers wait on each other instead of deadlocking.
  const known = new Set(
    (
      await tx
        .select({ id: driver.id })
        .from(driver)
        .where(inArray(driver.id, ids))
        .orderBy(asc(driver.id))
        .for("no key update")
    ).map((d) => d.id),
  );
  const seen = new Set<string>();
  items.forEach((item, i) => {
    if (!known.has(item.driverId)) throw badInput(`items.${i}.driverId`, "no such driver");
    const id = `${item.driverId}:${item.measure}`;
    if (seen.has(id)) throw badInput(`items.${i}`, "this driver's measure is given twice");
    seen.add(id);
    if (item.value === null) return;
    if (item.measure === "fuel_mpg" && item.value <= 0) throw badInput(`items.${i}.value`, "must be over 0");
    if ((item.measure === "idle_percent" || item.measure === "safety_score") && item.value > 100)
      throw badInput(`items.${i}.value`, "must be at most 100");
  });
  const before = new Map(
    (await listMeasures(tx, { month })).map((r) => [`${r.driverId}:${r.measure}`, Number(r.value)]),
  );
  for (const { driverId, measure, value } of items) {
    const was = before.get(`${driverId}:${measure}`) ?? null;
    if (was === value) continue;
    if (value === null)
      await tx
        .delete(driverMeasure)
        .where(
          and(
            eq(driverMeasure.driverId, driverId),
            eq(driverMeasure.month, month),
            eq(driverMeasure.measure, measure),
          ),
        );
    else {
      const set = { value: value.toFixed(2), updatedBy: actor.principalId, updatedAt: new Date() };
      await tx
        .insert(driverMeasure)
        .values({ driverId, month, measure, ...set })
        .onConflictDoUpdate({
          target: [driverMeasure.driverId, driverMeasure.month, driverMeasure.measure],
          set,
        });
    }
    writeEvent(tx, {
      type: `${DRIVER_MEASURE_KIND}.updated`,
      entityKind: DRIVER_MEASURE_KIND,
      entityId: driverId,
      actor,
      payload: { driverId, month, measure, was, now: value },
    });
  }
  return listMeasures(tx, { month });
}
