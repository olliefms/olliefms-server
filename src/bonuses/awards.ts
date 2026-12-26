import { and, desc, eq, inArray, lt } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import {
  type BonusDecision,
  type BonusExcuse,
  bonusAward,
  bonusExcuse,
  bonusProgram,
  driver,
  driverReferral,
  loadStop,
  tripStop,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { Problem } from "../http/problems.js";
import { raiseNotification } from "../notifications/raise.js";
import { createAdjustment, voidAdjustment } from "../settlements/store.js";
import { BONUS_LOCK, findProgram, type Program, refuse } from "./programs.js";
import { type AwardRow, bonusNow, computedOf } from "./results.js";
import { periodName } from "./rules.js";

// What the office decides about bonuses (docs/design/bonuses.md): approving,
// declining, taking back, excusing. An approved bonus is an ordinary pay
// adjustment from then on.

export const BONUS_AWARD_KIND = "bonus_award";
export const BONUS_EXCUSE_KIND = "bonus_excuse";
export const DRIVER_REFERRAL_KIND = "driver_referral";
export const BONUS_APPROVED = "bonus.approved";

const amountColumn = (n: number) => n.toFixed(2);
const conflict = (slug: string, detail: string, extra?: Record<string, unknown>) =>
  new Problem(409, slug, "Conflict", detail, extra);

export type DecisionItem = {
  programId: string;
  driverId: string;
  key: string;
  // What the caller was shown; null: it could not be worked out yet.
  seen: number | null;
  amount?: number | undefined;
  reason?: string | undefined;
};

const awardEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated",
  row: AwardRow,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, {
    type: `${BONUS_AWARD_KIND}.${type}`,
    entityKind: BONUS_AWARD_KIND,
    entityId: row.id,
    actor,
    payload: { ...payload, driverId: row.driverId, programId: row.programId },
  });

// All of them or none.
export async function decide(
  tx: Tx,
  actor: SignedIn,
  decision: BonusDecision,
  items: DecisionItem[],
  now = new Date(),
): Promise<AwardRow[]> {
  await lockForTenant(tx, BONUS_LOCK);
  const out: Array<{ index: number; row: AwardRow }> = [];
  const changed: Array<{ item: number; amount: number | null }> = [];
  for (const programId of [...new Set(items.map((i) => i.programId))]) {
    const at = items.findIndex((i) => i.programId === programId);
    const program = await findProgram(tx, programId);
    if (!program) throw refuse([{ path: `items.${at}.programId`, message: "no such bonus program" }]);
    const mine = items.flatMap((item, index) => (item.programId === programId ? [{ item, index }] : []));
    const found = await bonusNow(
      tx,
      program,
      mine.map((m) => m.item),
      now,
    );
    const standing = await tx
      .select({ driverId: bonusAward.driverId, key: bonusAward.key, undoneAt: bonusAward.undoneAt })
      .from(bonusAward)
      .where(
        and(
          eq(bonusAward.programId, programId),
          inArray(
            bonusAward.driverId,
            mine.map((m) => m.item.driverId),
          ),
        ),
      );
    const taken = new Set(standing.filter((s) => s.undoneAt === null).map((s) => `${s.driverId}:${s.key}`));
    for (const { item, index } of mine) {
      const id = `${item.driverId}:${item.key}`;
      if (taken.has(id))
        throw conflict(
          "bonus-decided",
          "This bonus was decided already. Undo that first to decide it again",
          {
            item: index,
          },
        );
      taken.add(id);
      const due = found.get(id);
      if (!due)
        throw refuse([
          {
            path: `items.${index}`,
            message: "no such bonus: its period is not over, or it isn't for this driver",
          },
        ]);
      const computed = due.result.amount;
      if (computed !== item.seen) {
        changed.push({ item: index, amount: computed });
        continue;
      }
      const amount = decision === "declined" ? 0 : (item.amount ?? computed);
      if (amount === null || (decision === "approved" && amount <= 0))
        throw refuse([{ path: `items.${index}.amount`, message: "give the amount to pay" }]);
      if (item.reason === undefined && (decision === "declined" || amount !== computed))
        throw refuse([{ path: `items.${index}.reason`, message: "say why; the driver reads it" }]);
      const pay =
        decision === "approved"
          ? await createAdjustment(
              tx,
              actor,
              {
                driverId: item.driverId,
                kind: "bonus",
                amount,
                occurredOn: due.to,
                note: `${program.name}, ${periodName(program.period, due)}`,
              },
              now,
            )
          : undefined;
      const [row] = (await tx
        .insert(bonusAward)
        .values({
          programId,
          driverId: item.driverId,
          key: item.key,
          fromDay: due.from,
          toDay: due.to,
          decision,
          computed: computed === null ? null : amountColumn(computed),
          amount: amountColumn(amount),
          reason: item.reason ?? null,
          result: due.result,
          adjustmentId: pay?.id ?? null,
          decidedBy: actor.principalId,
          decidedAt: now,
        })
        .returning()) as [AwardRow];
      awardEvent(tx, actor, "created", row, { decision, amount, key: row.key });
      if (decision === "approved" && due.driver.principalId)
        raiseNotification(tx, {
          type: BONUS_APPROVED,
          entity: { kind: BONUS_AWARD_KIND, id: row.id },
          data: {
            name: program.name,
            period: periodName(program.period, due),
            amount,
            driverId: item.driverId,
          },
          target: { kind: "principal", principalId: due.driver.principalId },
          key: `${BONUS_APPROVED}:${row.id}`,
        });
      out.push({ index, row });
    }
  }
  if (changed.length)
    throw conflict(
      "bonus-changed",
      "A record behind these bonuses changed since they were shown. Look at them again",
      { changed },
    );
  return out.sort((a, b) => a.index - b.index).map((o) => o.row);
}

const lockAward = async (tx: Tx, id: string) =>
  (await tx.select().from(bonusAward).where(eq(bonusAward.id, id)).for("update"))[0];

// Takes a decision back, and the pay it made with it unless a statement has
// counted that. The bonus is then to be decided again.
export async function undo(tx: Tx, actor: SignedIn, id: string, reason: string, now = new Date()) {
  await lockForTenant(tx, BONUS_LOCK);
  const before = await lockAward(tx, id);
  if (!before) return undefined;
  if (before.undoneAt) throw conflict("bonus-undone", "This decision was taken back already");
  if (before.adjustmentId) await voidAdjustment(tx, actor, before.adjustmentId, reason, true);
  const [row] = (await tx
    .update(bonusAward)
    .set({ undoneAt: now, undoneBy: actor.principalId, undoReason: reason })
    .where(eq(bonusAward.id, id))
    .returning()) as [AwardRow];
  awardEvent(tx, actor, "updated", row, { changed: ["undone"], reason });
  return row;
}

// A record changed after the decision, and the decision stands all the same.
export async function keep(tx: Tx, actor: SignedIn, id: string, seen: number | null, now = new Date()) {
  await lockForTenant(tx, BONUS_LOCK);
  const before = await lockAward(tx, id);
  if (!before) return undefined;
  if (before.undoneAt) throw conflict("bonus-undone", "This decision was taken back");
  const program = (await findProgram(tx, before.programId)) as Program;
  const found = await bonusNow(tx, program, [before], now, true);
  const due = found.get(`${before.driverId}:${before.key}`);
  const current = due ? due.result.amount : 0;
  // The list shows null for one that is gone.
  if (current !== seen && !(due === undefined && seen === null))
    throw conflict(
      "bonus-changed",
      "A record behind this bonus changed since it was shown. Look at it again",
      {
        amount: current,
      },
    );
  if (current === computedOf(before)) return before;
  const [row] = (await tx
    .update(bonusAward)
    .set({ computed: current === null ? null : amountColumn(current) })
    .where(eq(bonusAward.id, id))
    .returning()) as [AwardRow];
  awardEvent(tx, actor, "updated", row, changePayload(BONUS_AWARD_KIND, before, row, ["computed"]));
  return row;
}

export type NamedAward = AwardRow & { programName: string; driverName: string };
export async function listAwards(
  db: Pick<Tx, "select">,
  q: Paging & {
    after?: string | undefined;
    programId?: string | undefined;
    driverId?: string | undefined;
    id?: string | undefined;
  },
): Promise<Listed<NamedAward>> {
  const filters = and(
    q.id ? eq(bonusAward.id, q.id) : undefined,
    q.programId ? eq(bonusAward.programId, q.programId) : undefined,
    q.driverId ? eq(bonusAward.driverId, q.driverId) : undefined,
  );
  const rows = await db
    .select({ award: bonusAward, programName: bonusProgram.name, driverName: driver.name })
    .from(bonusAward)
    .innerJoin(bonusProgram, eq(bonusProgram.id, bonusAward.programId))
    .innerJoin(driver, eq(driver.id, bonusAward.driverId))
    .where(and(filters, q.after ? lt(bonusAward.id, q.after) : undefined))
    .orderBy(desc(bonusAward.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: rows.map((r) => ({ ...r.award, programName: r.programName, driverName: r.driverName })),
    total: await countOf(db, q, bonusAward, filters),
  };
}

// ---- excuses ----

export type ExcuseRow = typeof bonusExcuse.$inferSelect;

// Null: held against the crew again. Undefined: no such stop on the trip.
export async function setExcuse(
  tx: Tx,
  actor: SignedIn,
  where: { tripId: string; stopId: string; what: BonusExcuse },
  reason: string | null,
  now = new Date(),
): Promise<ExcuseRow | null | undefined> {
  const [stop] = await tx
    .select({ id: tripStop.id, type: loadStop.type })
    .from(tripStop)
    .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .where(and(eq(tripStop.id, where.stopId), eq(tripStop.tripId, where.tripId)))
    .for("key share", { of: tripStop });
  if (!stop) return undefined;
  const same = and(eq(bonusExcuse.tripStopId, stop.id), eq(bonusExcuse.what, where.what));
  const event = (excused: boolean) =>
    writeEvent(tx, {
      type: `${BONUS_EXCUSE_KIND}.${excused ? "created" : "deleted"}`,
      entityKind: BONUS_EXCUSE_KIND,
      entityId: stop.id,
      actor,
      payload: { tripId: where.tripId, what: where.what, ...(excused ? { reason } : {}) },
    });
  if (reason === null) {
    const gone = await tx.delete(bonusExcuse).where(same).returning();
    if (gone.length) event(false);
    return null;
  }
  if (!stop.type)
    throw refuse([{ path: "stopId", message: "only a load's pickup or delivery counts towards a bonus" }]);
  if (where.what === "paperwork" && stop.type !== "delivery")
    throw refuse([{ path: "stopId", message: "paperwork counts at the load's delivery" }]);
  const [was] = await tx.select().from(bonusExcuse).where(same);
  if (was?.reason === reason) return was;
  const values = { reason, excusedBy: actor.principalId, excusedAt: now };
  const [row] = (await tx
    .insert(bonusExcuse)
    .values({ tripStopId: stop.id, what: where.what, ...values })
    .onConflictDoUpdate({ target: [bonusExcuse.tripStopId, bonusExcuse.what], set: values })
    .returning()) as [ExcuseRow];
  event(true);
  return row;
}

// ---- referrals ----

export type Referral = { referredBy: { id: string; name: string } | null };

export async function readReferral(db: Pick<Tx, "select">, driverId: string): Promise<Referral | undefined> {
  const [who] = await db.select({ id: driver.id }).from(driver).where(eq(driver.id, driverId));
  if (!who) return undefined;
  const [row] = await db
    .select({ id: driver.id, name: driver.name })
    .from(driverReferral)
    .innerJoin(driver, eq(driver.id, driverReferral.referredBy))
    .where(eq(driverReferral.driverId, driverId));
  return { referredBy: row ?? null };
}

export async function setReferral(
  tx: Tx,
  actor: SignedIn,
  driverId: string,
  by: string | null,
): Promise<Referral | undefined> {
  const [locked] = await tx
    .select({ id: driver.id })
    .from(driver)
    .where(eq(driver.id, driverId))
    .for("no key update");
  const before = locked && (await readReferral(tx, driverId));
  if (!before) return undefined;
  if ((before.referredBy?.id ?? null) === by) return before;
  if (by === driverId) throw refuse([{ path: "referredBy", message: "a driver can't refer themselves" }]);
  if (by === null) await tx.delete(driverReferral).where(eq(driverReferral.driverId, driverId));
  else {
    const [other] = await tx.select({ id: driver.id }).from(driver).where(eq(driver.id, by));
    if (!other) throw refuse([{ path: "referredBy", message: "no such driver" }]);
    const values = { referredBy: by, updatedBy: actor.principalId, updatedAt: new Date() };
    await tx
      .insert(driverReferral)
      .values({ driverId, ...values })
      .onConflictDoUpdate({ target: driverReferral.driverId, set: values });
  }
  const after = (await readReferral(tx, driverId)) as Referral;
  writeEvent(tx, {
    type: `${DRIVER_REFERRAL_KIND}.updated`,
    entityKind: DRIVER_REFERRAL_KIND,
    entityId: driverId,
    actor,
    payload: changePayload(DRIVER_REFERRAL_KIND, before, after, ["referredBy"]),
  });
  return after;
}
