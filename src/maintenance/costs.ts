import { and, asc, between, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { expense, maintenanceRecord, position, trailer, truck } from "../db/schema/index.js";
import { cents } from "../loads/store.js";

// What maintenance cost over a period (decision MA3): the approved expenses
// that name a maintenance record, incurred from `from` to `to` inclusive,
// grouped by truck or trailer, or by the record's category. A truck's group
// also carries the miles it ran over the period, when its readings show them,
// and the cost per mile. Nothing here is stored: the money stays on the
// expenses.

export const COST_GROUPS = ["unit", "category"] as const;
export type CostGroup = (typeof COST_GROUPS)[number];

export type CostTotal = {
  key: string;
  unitKind: "truck" | "trailer" | null;
  unitNumber: string | null;
  records: number;
  expenses: number;
  // Cents.
  approved: number;
  byCategory: Record<string, number>;
  miles: number | null;
};

const DAY_MS = 86_400_000;
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

// The highest odometer a truck reported on or before a day's end (positions,
// maintenance records, expenses). Odometers only go up.
async function odometerBy(db: Pick<Tx, "select">, truckId: string, before: string): Promise<number | null> {
  const [p] = await db
    .select({ v: sql<string | null>`max(${position.odometerMiles})` })
    .from(position)
    .where(
      and(
        eq(position.truckId, truckId),
        isNotNull(position.odometerMiles),
        lt(position.recordedAt, new Date(`${before}T00:00:00Z`)),
      ),
    );
  const [r] = await db
    .select({ v: sql<number | null>`max(${maintenanceRecord.odometer})` })
    .from(maintenanceRecord)
    .where(and(eq(maintenanceRecord.truckId, truckId), lt(maintenanceRecord.completedOn, before)));
  const [e] = await db
    .select({ v: sql<number | null>`max(${expense.odometer})` })
    .from(expense)
    .where(and(eq(expense.truckId, truckId), lt(expense.incurredOn, before)));
  const xs = [p?.v, r?.v, e?.v].filter((v) => v !== null && v !== undefined).map(Number);
  return xs.length ? Math.floor(Math.max(...xs)) : null;
}

// Miles a truck ran from the start of `from` to the end of `to`: the latest
// reading by the end less the latest reading before the start. Null when
// either end has no reading.
export async function milesBetween(
  db: Pick<Tx, "select">,
  truckId: string,
  from: string,
  to: string,
): Promise<number | null> {
  const start = await odometerBy(db, truckId, from);
  const end = await odometerBy(db, truckId, nextDay(to));
  if (start === null || end === null || end < start) return null;
  return end - start;
}

export async function maintenanceCosts(
  db: Pick<Tx, "select">,
  q: {
    from: string;
    to: string;
    groupBy: CostGroup;
    truckId?: string | undefined;
    trailerId?: string | undefined;
  },
): Promise<CostTotal[]> {
  const rows = await db
    .select({
      expenseId: expense.id,
      approvedAmount: expense.approvedAmount,
      maintenanceId: maintenanceRecord.id,
      category: maintenanceRecord.category,
      truckId: maintenanceRecord.truckId,
      trailerId: maintenanceRecord.trailerId,
    })
    .from(expense)
    .innerJoin(maintenanceRecord, eq(maintenanceRecord.id, expense.maintenanceId))
    .where(
      and(
        eq(expense.status, "approved"),
        between(expense.incurredOn, q.from, q.to),
        q.truckId ? eq(maintenanceRecord.truckId, q.truckId) : undefined,
        q.trailerId ? eq(maintenanceRecord.trailerId, q.trailerId) : undefined,
      ),
    )
    .orderBy(asc(expense.id));
  const out = new Map<string, CostTotal & { recordIds: Set<string> }>();
  for (const r of rows) {
    const unitId = (r.truckId ?? r.trailerId) as string;
    const key = q.groupBy === "unit" ? unitId : r.category;
    let t = out.get(key);
    if (!t) {
      t = {
        key,
        unitKind: q.groupBy === "unit" ? (r.truckId ? "truck" : "trailer") : null,
        unitNumber: null,
        records: 0,
        expenses: 0,
        approved: 0,
        byCategory: {},
        miles: null,
        recordIds: new Set(),
      };
      out.set(key, t);
    }
    const amount = r.approvedAmount === null ? 0 : cents(r.approvedAmount);
    t.expenses += 1;
    t.approved += amount;
    t.byCategory[r.category] = (t.byCategory[r.category] ?? 0) + amount;
    t.recordIds.add(r.maintenanceId);
  }
  const totals = [...out.values()];
  if (q.groupBy === "unit") {
    const truckIds = totals.filter((t) => t.unitKind === "truck").map((t) => t.key);
    const trailerIds = totals.filter((t) => t.unitKind === "trailer").map((t) => t.key);
    const numbers = new Map<string, string>();
    if (truckIds.length)
      for (const u of await db
        .select({ id: truck.id, n: truck.unitNumber })
        .from(truck)
        .where(inArray(truck.id, truckIds)))
        numbers.set(u.id, u.n);
    if (trailerIds.length)
      for (const u of await db
        .select({ id: trailer.id, n: trailer.unitNumber })
        .from(trailer)
        .where(inArray(trailer.id, trailerIds)))
        numbers.set(u.id, u.n);
    for (const t of totals) {
      t.unitNumber = numbers.get(t.key) ?? null;
      if (t.unitKind === "truck") t.miles = await milesBetween(db, t.key, q.from, q.to);
    }
    totals.sort(
      (a, b) => (a.unitNumber ?? "").localeCompare(b.unitNumber ?? "") || a.key.localeCompare(b.key),
    );
  } else {
    totals.sort((a, b) => a.key.localeCompare(b.key));
  }
  return totals.map(({ recordIds, ...t }) => ({ ...t, records: recordIds.size }));
}
