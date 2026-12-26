import { and, asc, count, eq, gt, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { updateTrailer, updateTruck } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { driver, fleet, trailer, truck } from "../db/schema/index.js";
import { updateDriver } from "../drivers/store.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { lockFleet } from "../fleet/common.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Paging } from "../http/pagination.js";
import { assetUnavailable, driverUnavailable, fleetInUse, nameTaken } from "../http/problems.js";
import { assertPlanOpen } from "../payPlans/store.js";
import { keepingFirstDays } from "../perDiem/terms.js";

// Every write to the fleet table: the groups drivers, trucks and trailers run
// in. Which one each is in is a column of its own record, written by
// src/drivers/store.ts and src/assets/store.ts. All of them take the same lock
// first (lockFleet), so archiving a fleet and putting someone in it never cross.

export type FleetRow = typeof fleet.$inferSelect;
// How many active drivers, trucks and trailers are in it now.
export type FleetWithSize = FleetRow & { drivers: number; trucks: number; trailers: number };

export type FleetInput = {
  name: string;
  notes?: string | null | undefined;
  // How its drivers are paid who have no plan of their own. Null: the company's.
  payPlanId?: string | null | undefined;
};
export type FleetPatch = { [K in keyof FleetInput]?: FleetInput[K] | undefined } & {
  archived?: boolean | undefined;
};

const nameTakenProblem = () => nameTaken("Another fleet has this name");

async function guardName<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code === UNIQUE_VIOLATION && constraint === "fleet_name_unique") throw nameTakenProblem();
    throw err;
  }
}

async function assertNameFree(tx: Tx, name: string, except?: string) {
  const [clash] = await tx
    .select({ id: fleet.id })
    .from(fleet)
    .where(and(eq(sql`lower(${fleet.name})`, name.toLowerCase()), except ? ne(fleet.id, except) : undefined))
    .limit(1);
  if (clash) throw nameTakenProblem();
}

async function withSize(db: Pick<Tx, "select">, rows: FleetRow[]): Promise<FleetWithSize[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const sizeOf = async (table: typeof driver | typeof truck | typeof trailer) =>
    new Map(
      (
        await db
          .select({ id: table.fleetId, n: count() })
          .from(table)
          .where(and(inArray(table.fleetId, ids), isNull(table.archivedAt)))
          .groupBy(table.fleetId)
      ).map((r) => [r.id, r.n]),
    );
  const drivers = await sizeOf(driver);
  const trucks = await sizeOf(truck);
  const trailers = await sizeOf(trailer);
  return rows.map((r) => ({
    ...r,
    drivers: drivers.get(r.id) ?? 0,
    trucks: trucks.get(r.id) ?? 0,
    trailers: trailers.get(r.id) ?? 0,
  }));
}

const event = (tx: Tx, actor: SignedIn, type: string, id: string, payload: Record<string, unknown>) =>
  writeEvent(tx, { type, entityKind: "fleet", entityId: id, actor, payload });

export async function createFleet(tx: Tx, actor: SignedIn, input: FleetInput): Promise<FleetWithSize> {
  await lockFleet(tx);
  await assertNameFree(tx, input.name);
  if (input.payPlanId) await assertPlanOpen(tx, input.payPlanId);
  const [row] = await guardName(
    tx
      .insert(fleet)
      .values({
        name: input.name,
        notes: input.notes ?? null,
        payPlanId: input.payPlanId ?? null,
        createdBy: actor.principalId,
      })
      .returning(),
  );
  if (!row) throw new Error("createFleet: insert returned no row");
  event(tx, actor, "fleet.created", row.id, { name: row.name });
  return { ...row, drivers: 0, trucks: 0, trailers: 0 };
}

// The fleet as it is after the patch, or undefined when there is none. A patch
// that changes nothing writes nothing.
export async function updateFleet(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: FleetPatch,
  now = new Date(),
): Promise<FleetWithSize | undefined> {
  await lockFleet(tx);
  const [before] = await withSize(tx, await tx.select().from(fleet).where(eq(fleet.id, id)).for("update"));
  if (!before) return undefined;
  const next: Partial<FleetRow> = {};
  if (patch.name !== undefined && patch.name !== before.name) next.name = patch.name;
  if (patch.notes !== undefined && patch.notes !== before.notes) next.notes = patch.notes;
  if (patch.archived !== undefined && patch.archived !== (before.archivedAt !== null)) {
    if (patch.archived && before.drivers + before.trucks + before.trailers > 0) {
      throw fleetInUse("Active drivers, trucks or trailers are in this fleet; move them out first");
    }
    next.archivedAt = patch.archived ? now : null;
  }
  const payPlanId = patch.payPlanId === undefined ? before.payPlanId : patch.payPlanId;
  const restoring = patch.archived === false && before.archivedAt !== null;
  if (payPlanId !== null && (payPlanId !== before.payPlanId || restoring))
    await assertPlanOpen(tx, payPlanId);
  if (payPlanId !== before.payPlanId) next.payPlanId = payPlanId;
  const changed = Object.keys(next).map((key) => (key === "archivedAt" ? "archived" : key));
  if (!changed.length) return before;
  // A change of case alone is the same name to the index, and allowed.
  if (next.name !== undefined) await assertNameFree(tx, next.name, id);
  const write = () => guardName(tx.update(fleet).set(next).where(eq(fleet.id, id)).returning());
  const crew =
    next.payPlanId === undefined
      ? []
      : await tx
          .select({ id: driver.id })
          .from(driver)
          .where(and(eq(driver.fleetId, id), isNull(driver.payPlanId)));
  const [row] = crew.length
    ? await keepingFirstDays(
        tx,
        actor,
        crew.map((d) => d.id),
        write,
        now,
      )
    : await write();
  if (!row) throw new Error("updateFleet: update returned no row");
  event(tx, actor, "fleet.updated", row.id, changePayload("fleet", before, row, changed));
  return { ...before, ...row };
}

export type FleetMembers = { driverIds: string[]; truckIds: string[]; trailerIds: string[] };

// Puts these drivers, trucks and trailers in the fleet, each taken out of the
// one it was in. All of them or none. How many of each moved, or undefined
// when there is no such fleet.
export async function addToFleet(tx: Tx, actor: SignedIn, id: string, members: FleetMembers) {
  await lockFleet(tx);
  const [group] = await tx.select({ id: fleet.id }).from(fleet).where(eq(fleet.id, id));
  if (!group) return undefined;
  const move = async (
    ids: string[],
    table: typeof driver | typeof truck | typeof trailer,
    put: (memberId: string) => Promise<unknown>,
    missing: (memberId: string) => Error,
  ) => {
    const wanted = [...new Set(ids)];
    if (!wanted.length) return 0;
    const found = await tx
      .select({ id: table.id, fleetId: table.fleetId })
      .from(table)
      .where(inArray(table.id, wanted));
    let moved = 0;
    for (const memberId of wanted) {
      const row = found.find((f) => f.id === memberId);
      if (!row) throw missing(memberId);
      if (row.fleetId === id) continue;
      await put(memberId);
      moved++;
    }
    return moved;
  };
  const patch = { fleetId: id };
  return {
    drivers: await move(
      members.driverIds,
      driver,
      (m) => updateDriver(tx, actor, m, patch),
      (m) => driverUnavailable(`No driver has the id ${m}`),
    ),
    trucks: await move(
      members.truckIds,
      truck,
      (m) => updateTruck(tx, actor, m, patch),
      (m) => assetUnavailable(`No truck has the id ${m}`),
    ),
    trailers: await move(
      members.trailerIds,
      trailer,
      (m) => updateTrailer(tx, actor, m, patch),
      (m) => assetUnavailable(`No trailer has the id ${m}`),
    ),
  };
}

export const findFleet = async (db: Pick<Tx, "select">, id: string) =>
  (await withSize(db, await db.select().from(fleet).where(eq(fleet.id, id))))[0];

export async function listFleets(
  db: Pick<Tx, "select">,
  q: Paging & { after?: string | undefined; archived: "false" | "true" | "any" },
) {
  const filters = and(
    q.archived === "false" ? isNull(fleet.archivedAt) : undefined,
    q.archived === "true" ? isNotNull(fleet.archivedAt) : undefined,
  );
  const rows = await db
    .select()
    .from(fleet)
    .where(and(filters, q.after ? gt(fleet.id, q.after) : undefined))
    .orderBy(asc(fleet.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await withSize(db, rows), total: await countOf(db, q, fleet, filters) };
}
