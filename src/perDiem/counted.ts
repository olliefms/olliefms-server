import { and, asc, eq, gte, lte } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { perDiemCounted } from "../db/schema/index.js";

// Which days were counted at all: per diem may be switched on in the middle of
// a year, off for a while, or a driver have no home place, and a list of days away has to say so.

export type Days = { from: string; to: string };

export const nextDay = (day: string, by = 1) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);

// Joins these days to the stretches they touch. Where the days are counted,
// under that transaction's lock on the driver's count.
export async function markCounted(tx: Tx, driverId: string, { from, to }: Days) {
  const touching = and(
    eq(perDiemCounted.driverId, driverId),
    lte(perDiemCounted.firstDay, nextDay(to)),
    gte(perDiemCounted.lastDay, nextDay(from, -1)),
  );
  const had = await tx.select().from(perDiemCounted).where(touching);
  if (had.some((h) => h.firstDay <= from && h.lastDay >= to)) return;
  if (had.length) await tx.delete(perDiemCounted).where(touching);
  await tx.insert(perDiemCounted).values({
    driverId,
    firstDay: [from, ...had.map((h) => h.firstDay)].sort()[0] as string,
    lastDay: [to, ...had.map((h) => h.lastDay)].sort().at(-1) as string,
  });
}

// The counted part of these days, oldest first.
export async function countedIn(
  db: Pick<Tx, "select">,
  driverId: string,
  { from, to }: Days,
): Promise<Days[]> {
  const rows = await db
    .select()
    .from(perDiemCounted)
    .where(
      and(
        eq(perDiemCounted.driverId, driverId),
        lte(perDiemCounted.firstDay, to),
        gte(perDiemCounted.lastDay, from),
      ),
    )
    .orderBy(asc(perDiemCounted.firstDay));
  return rows.map((r) => ({
    from: r.firstDay < from ? from : r.firstDay,
    to: r.lastDay > to ? to : r.lastDay,
  }));
}
