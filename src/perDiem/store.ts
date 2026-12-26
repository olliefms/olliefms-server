import { and, asc, eq, gte, lte } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { type AwayCorrection, driver, driverAwayDay } from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { midnight } from "../fleet/days.js";
import { Problem } from "../http/problems.js";
import { localDay } from "../ifta/distance.js";
import { payZoneOf } from "../settlements/compute.js";
import { crewTrips } from "./trips.js";

// Reading a driver's days away, and what the office makes of them.

export const AWAY_DAY_KIND = "driver_away_day";
export type AwayDayRow = typeof driverAwayDay.$inferSelect;
const DAY_MS = 86_400_000;

export async function findCrew(db: Pick<Tx, "select">, id: string) {
  const [row] = await db
    .select({ id: driver.id, name: driver.name, classification: driver.classification })
    .from(driver)
    .where(eq(driver.id, id));
  return row;
}

const within = (driverId: string, from: string, to: string) =>
  and(eq(driverAwayDay.driverId, driverId), gte(driverAwayDay.day, from), lte(driverAwayDay.day, to));

export const listAwayDays = (db: Pick<Tx, "select">, driverId: string, from: string, to: string) =>
  db
    .select()
    .from(driverAwayDay)
    .where(within(driverId, from, to))
    .orderBy(asc(driverAwayDay.day));

export type Correction = {
  from: string;
  to: string;
  // as_found: they are right as they were found. null: takes a correction back.
  counts: AwayCorrection | "as_found" | null;
  reason?: string | undefined;
};

export async function correctDays(
  tx: Tx,
  actor: SignedIn,
  driverId: string,
  input: Correction,
  now = new Date(),
): Promise<AwayDayRow[] | undefined> {
  // Locked, so that two people adding the same day don't meet at the insert.
  const [who] = await tx
    .select({ id: driver.id, classification: driver.classification })
    .from(driver)
    .where(eq(driver.id, driverId))
    .for("no key update");
  if (!who) return undefined;
  const zone = await payZoneOf(tx, driverId);
  if (input.to >= localDay(now, zone))
    throw new Problem(400, "validation", "Bad Request", "Only days that are over are corrected", {
      errors: [{ path: "to", message: "must be before today" }],
    });
  const rows = await tx
    .select()
    .from(driverAwayDay)
    .where(within(driverId, input.from, input.to))
    .orderBy(asc(driverAwayDay.day))
    .for("update");
  const paid = rows.find((r) => r.settledMethod !== null && r.settledMethod !== "none");
  if (paid)
    throw new Problem(
      409,
      "settled",
      "Conflict",
      `An approved statement paid per diem by ${paid.day}: reopen it first, or correct the pay with an adjustment on the next one`,
      { settlementId: paid.settlementId, day: paid.day },
    );
  const reason = input.reason ?? "Confirmed as found";
  const by = { correctedBy: actor.principalId, correctedAt: now };
  const changed: Array<{ day: string; before: string | null; after: string | null }> = [];
  for (const r of rows) {
    // Said already: who said it and why is the proof of that day.
    if (input.counts === "as_found" && r.correction !== null) continue;
    const next = input.counts === "as_found" ? r.found : input.counts;
    if (next === r.correction && (next === null || reason === r.correctionReason)) continue;
    changed.push({ day: r.day, before: r.correction ?? r.found, after: next ?? r.found });
    const at = and(eq(driverAwayDay.driverId, driverId), eq(driverAwayDay.day, r.day));
    if (next !== null)
      await tx
        .update(driverAwayDay)
        .set({ correction: next, correctionReason: reason, ...by })
        .where(at);
    // A day only the office knew of goes with its correction.
    else if (r.found === null) await tx.delete(driverAwayDay).where(at);
    else
      await tx
        .update(driverAwayDay)
        .set({ correction: null, correctionReason: null, correctedBy: null, correctedAt: null })
        .where(at);
  }
  if (input.counts !== null && input.counts !== "as_found" && input.counts !== "none") {
    const had = new Set(rows.map((r) => r.day));
    // The trip they were on, for its way of paying per diem; the later of two.
    const trips = (await crewTrips(tx, driverId, new Date(midnight(input.from, zone)), now))
      .filter((t) => t.present)
      .sort((a, b) => b.from - a.from);
    for (
      let ms = Date.parse(`${input.from}T00:00:00Z`);
      ms <= Date.parse(`${input.to}T00:00:00Z`);
      ms += DAY_MS
    ) {
      const day = new Date(ms).toISOString().slice(0, 10);
      if (had.has(day)) continue;
      changed.push({ day, before: null, after: input.counts });
      const [start, end] = [midnight(day, zone), midnight(day, zone, 1)];
      await tx.insert(driverAwayDay).values({
        driverId,
        day,
        tripId: trips.find((t) => t.from < end && t.to > start)?.id ?? null,
        classification: who.classification,
        awayFrom: new Date(start),
        awayTo: new Date(end),
        correction: input.counts,
        correctionReason: reason,
        ...by,
      });
    }
  }
  if (changed.length)
    writeEvent(tx, {
      type: `${AWAY_DAY_KIND}.updated`,
      entityKind: AWAY_DAY_KIND,
      entityId: driverId,
      actor,
      payload: { driverId, days: changed, ...(input.counts === null ? {} : { reason }) },
    });
  return listAwayDays(tx, driverId, input.from, input.to);
}
