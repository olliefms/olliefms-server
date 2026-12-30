import { and, asc, eq, gt, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import { badInput, setDocuments, unavailable } from "../compliance/links.js";
import type { ComplianceWriter } from "../compliance/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import { type CarrierDetails, carrierDetailsOf } from "../customers/carrier.js";
import type { Tx } from "../db/client.js";
import { carrierLease, carrierLeaseTruck, customer, documentLink, truck } from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { lockFleet } from "../fleet/common.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { leaseState } from "../http/problems.js";

// Every write to leases of the company's trucks to a carrier (decisions LE1 to
// LE12, docs/design/leases.md). Each takes the fleet lock first, so a truck is
// put on one lease at a time and is not archived meanwhile.

export const LEASE_KIND = "lease" as const;
export const LEASE_STATUSES = ["upcoming", "active", "ending", "ended", "archived"] as const;
export type LeaseStatus = (typeof LEASE_STATUSES)[number];

export type LeaseRow = typeof carrierLease.$inferSelect;
export type LeaseTruck = {
  id: string;
  truckId: string;
  unitNumber: string;
  iftaCoverage: string;
  addedOn: string;
  removedOn: string | null;
};
export type LeaseRecord = LeaseRow & {
  status: LeaseStatus;
  carrier: CarrierDetails;
  trucks: LeaseTruck[];
  documentIds: string[];
};

// The company's date, and how many days ahead an end is said to be near.
export type LeaseClock = { today: string; noticeDays: number };

export type LeaseFields = {
  number?: string | null | undefined;
  startsOn?: string | undefined;
  endsOn?: string | null | undefined;
  agreementInCab?: boolean | undefined;
  notes?: string | null | undefined;
  documentIds?: string[] | undefined;
};
export type LeaseInput = LeaseFields & {
  carrierId: string;
  startsOn: string;
  truckIds?: string[] | undefined;
};
export type LeasePatch = LeaseFields & { archived?: boolean | undefined };

const statusSql = (clock: LeaseClock) => sql<LeaseStatus>`case
  when ${carrierLease.archivedAt} is not null then 'archived'
  when ${carrierLease.startsOn} > ${clock.today}::date then 'upcoming'
  when ${carrierLease.endsOn} < ${clock.today}::date then 'ended'
  when ${carrierLease.endsOn} <= ${clock.today}::date + ${clock.noticeDays}::int then 'ending'
  else 'active' end`;

const event = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated" | "truck_added" | "truck_removed",
  id: string,
  payload: Record<string, unknown>,
) => writeEvent(tx, { type: `${LEASE_KIND}.${type}`, entityKind: LEASE_KIND, entityId: id, actor, payload });

const selectLeases = (db: Pick<Tx, "select">, clock: LeaseClock) =>
  db
    .select({ row: carrierLease, status: statusSql(clock), carrier: customer })
    .from(carrierLease)
    .innerJoin(customer, eq(customer.id, carrierLease.carrierId));

async function decorate(
  db: Pick<Tx, "select">,
  rows: Array<{ row: LeaseRow; status: LeaseStatus; carrier: typeof customer.$inferSelect }>,
): Promise<LeaseRecord[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.row.id);
  const trucks = await db
    .select({
      leaseId: carrierLeaseTruck.leaseId,
      id: carrierLeaseTruck.id,
      truckId: carrierLeaseTruck.truckId,
      unitNumber: truck.unitNumber,
      iftaCoverage: truck.iftaCoverage,
      addedOn: carrierLeaseTruck.addedOn,
      removedOn: carrierLeaseTruck.removedOn,
    })
    .from(carrierLeaseTruck)
    .innerJoin(truck, eq(truck.id, carrierLeaseTruck.truckId))
    .where(inArray(carrierLeaseTruck.leaseId, ids))
    .orderBy(asc(carrierLeaseTruck.addedOn), asc(carrierLeaseTruck.id));
  const links = await db
    .select({ leaseId: documentLink.leaseId, documentId: documentLink.documentId })
    .from(documentLink)
    .where(inArray(documentLink.leaseId, ids))
    .orderBy(asc(documentLink.id));
  return rows.map(({ row, status, carrier }) => ({
    ...row,
    status,
    carrier: carrierDetailsOf(carrier),
    trucks: trucks.filter((t) => t.leaseId === row.id).map(({ leaseId: _, ...t }) => t),
    documentIds: links.filter((l) => l.leaseId === row.id).map((l) => l.documentId),
  }));
}

export async function findLease(
  db: Pick<Tx, "select">,
  id: string,
  clock: LeaseClock,
): Promise<LeaseRecord | undefined> {
  return (await decorate(db, await selectLeases(db, clock).where(eq(carrierLease.id, id))))[0];
}

export type LeaseQuery = Paging & {
  after?: string | undefined;
  carrierId?: string | undefined;
  // Leases that ever named this truck.
  truckId?: string | undefined;
  status?: LeaseStatus | undefined;
  archived?: "false" | "true" | "any" | undefined;
};

// Oldest first, by id.
export async function listLeases(
  db: Pick<Tx, "select">,
  q: LeaseQuery,
  clock: LeaseClock,
): Promise<Listed<LeaseRecord>> {
  const archived = q.status === "archived" ? "true" : (q.archived ?? "false");
  const filters = and(
    q.carrierId ? eq(carrierLease.carrierId, q.carrierId) : undefined,
    q.truckId
      ? inArray(
          carrierLease.id,
          db
            .select({ id: carrierLeaseTruck.leaseId })
            .from(carrierLeaseTruck)
            .where(eq(carrierLeaseTruck.truckId, q.truckId)),
        )
      : undefined,
    q.status ? sql`${statusSql(clock)} = ${q.status}` : undefined,
    archived === "false"
      ? isNull(carrierLease.archivedAt)
      : archived === "true"
        ? isNotNull(carrierLease.archivedAt)
        : undefined,
  );
  const rows = await selectLeases(db, clock)
    .where(and(filters, q.after ? gt(carrierLease.id, q.after) : undefined))
    .orderBy(asc(carrierLease.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await decorate(db, rows), total: await countOf(db, q, carrierLease, filters) };
}

// ---- writes ----

function checkDates(startsOn: string, endsOn: string | null) {
  if (endsOn && startsOn > endsOn) throw badInput("endsOn", "must be on or after startsOn");
}

// Every truck of the lease is on no other live lease on any of its days there.
// Asked after the write, under the fleet lock: refusing takes the write back.
async function assertAlone(tx: Tx, leaseId: string) {
  const from = (l: string, t: string): SQL => sql.raw(`greatest(${l}.starts_on, ${t}.added_on)`);
  const until = (l: string, t: string): SQL =>
    sql.raw(`least(coalesce(${l}.ends_on, 'infinity'), coalesce(${t}.removed_on - 1, 'infinity'))`);
  const { rows } = await tx.execute(sql`
    select k.unit_number, c.name, greatest(${from("l", "t")}, ${from("ol", "ot")})::text as on_day
    from carrier_lease l
    join carrier_lease_truck t on t.lease_id = l.id
    join carrier_lease_truck ot on ot.truck_id = t.truck_id and ot.id <> t.id
    join carrier_lease ol on ol.id = ot.lease_id and ol.archived_at is null
    join customer c on c.id = ol.carrier_id
    join truck k on k.id = t.truck_id
    where l.id = ${leaseId}::uuid and l.archived_at is null
      and ${from("l", "t")} <= ${until("l", "t")} and ${from("ol", "ot")} <= ${until("ol", "ot")}
      and ${from("l", "t")} <= ${until("ol", "ot")} and ${from("ol", "ot")} <= ${until("l", "t")}
    order by k.unit_number limit 1`);
  const [clash] = rows as Array<{ unit_number: string; name: string; on_day: string }>;
  if (clash) {
    throw leaseState(
      `Truck ${clash.unit_number} is on a lease to ${clash.name} on ${clash.on_day}; end that or take it off first`,
    );
  }
}

async function insertTrucks(tx: Tx, actor: SignedIn, leaseId: string, truckIds: string[], addedOn: string) {
  const ids = [...new Set(truckIds)];
  if (!ids.length) return;
  const found = await tx
    .select({ id: truck.id, unitNumber: truck.unitNumber, archivedAt: truck.archivedAt })
    .from(truck)
    .where(inArray(truck.id, ids));
  for (const id of ids) {
    const row = found.find((t) => t.id === id);
    if (!row) throw unavailable("truckIds", `No truck ${id}`);
    if (row.archivedAt) {
      throw unavailable("truckIds", `Truck ${row.unitNumber} is archived; restore it first`);
    }
  }
  await tx
    .insert(carrierLeaseTruck)
    .values(ids.map((truckId) => ({ leaseId, truckId, addedOn, createdBy: actor.principalId })));
}

export async function createLease(
  tx: Tx,
  w: ComplianceWriter,
  input: LeaseInput,
  clock: LeaseClock,
  now = new Date(),
): Promise<LeaseRecord> {
  await lockFleet(tx);
  checkDates(input.startsOn, input.endsOn ?? null);
  const [carrier] = await tx
    .select({ archivedAt: customer.archivedAt })
    .from(customer)
    .where(eq(customer.id, input.carrierId))
    .for("share");
  if (!carrier) throw unavailable("carrierId", `No customer ${input.carrierId}`);
  if (carrier.archivedAt) throw unavailable("carrierId", "The customer is archived; restore it first");
  const [created] = await tx
    .insert(carrierLease)
    .values({
      carrierId: input.carrierId,
      number: input.number ?? null,
      startsOn: input.startsOn,
      endsOn: input.endsOn ?? null,
      agreementInCab: input.agreementInCab ?? false,
      notes: input.notes ?? null,
      createdBy: w.actor.principalId,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: carrierLease.id });
  if (!created) throw new Error("createLease: insert returned no row");
  await insertTrucks(tx, w.actor, created.id, input.truckIds ?? [], input.startsOn);
  await assertAlone(tx, created.id);
  if (input.documentIds?.length) await setDocuments(tx, w, { leaseId: created.id }, input.documentIds);
  event(tx, w.actor, "created", created.id, {
    carrierId: input.carrierId,
    startsOn: input.startsOn,
    endsOn: input.endsOn ?? null,
    truckIds: [...new Set(input.truckIds ?? [])],
  });
  return (await findLease(tx, created.id, clock)) as LeaseRecord;
}

const PLAIN = ["number", "startsOn", "endsOn", "agreementInCab", "notes"] as const;
const sameIds = (a: string[], b: string[]) => [...new Set(a)].sort().join() === [...new Set(b)].sort().join();

// Not "for update": a document being linked to it at the same moment need not wait.
async function lockLease(tx: Tx, id: string): Promise<LeaseRow | undefined> {
  const [row] = await tx.select().from(carrierLease).where(eq(carrierLease.id, id)).for("no key update");
  return row;
}

// Only the fields given change; the carrier never does.
export async function updateLease(
  tx: Tx,
  w: ComplianceWriter,
  id: string,
  patch: LeasePatch,
  clock: LeaseClock,
  now = new Date(),
): Promise<LeaseRecord | undefined> {
  await lockFleet(tx);
  const before = await lockLease(tx, id);
  if (!before) return undefined;
  const was = (await findLease(tx, id, clock)) as LeaseRecord;
  const set: Record<string, unknown> = {};
  for (const key of PLAIN) {
    if (patch[key] !== undefined && patch[key] !== before[key]) set[key] = patch[key];
  }
  const changed = Object.keys(set);
  checkDates(
    patch.startsOn ?? before.startsOn,
    patch.endsOn !== undefined ? (patch.endsOn ?? null) : before.endsOn,
  );
  if (patch.archived !== undefined && patch.archived !== (before.archivedAt !== null)) {
    set.archivedAt = patch.archived ? now : null;
    changed.push("archived");
  }
  if (patch.documentIds !== undefined && !sameIds(patch.documentIds, was.documentIds)) {
    await setDocuments(tx, w, { leaseId: id }, patch.documentIds);
    changed.push("documentIds");
  }
  if (!changed.length) return was;
  await tx
    .update(carrierLease)
    .set({ ...set, updatedAt: now })
    .where(eq(carrierLease.id, id));
  // Trucks on it from its first day stay on it from its first day.
  if (set.startsOn) {
    const startsOn = set.startsOn as string;
    await tx
      .update(carrierLeaseTruck)
      .set({ addedOn: startsOn })
      .where(
        and(
          eq(carrierLeaseTruck.leaseId, id),
          eq(carrierLeaseTruck.addedOn, before.startsOn),
          or(isNull(carrierLeaseTruck.removedOn), gt(carrierLeaseTruck.removedOn, startsOn)),
        ),
      );
  }
  await assertAlone(tx, id);
  const after = (await findLease(tx, id, clock)) as LeaseRecord;
  event(tx, w.actor, "updated", id, changePayload(LEASE_KIND, was, after, changed));
  return after;
}

// Puts trucks on a lease, all or none. addedOn: today, or the lease's first
// day when that is later.
export async function addTrucks(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: { truckIds: string[]; addedOn?: string | undefined },
  clock: LeaseClock,
): Promise<LeaseRecord | undefined> {
  await lockFleet(tx);
  const lease = await lockLease(tx, id);
  if (!lease) return undefined;
  if (lease.archivedAt) throw leaseState("The lease is archived; restore it first");
  const addedOn = input.addedOn ?? (clock.today > lease.startsOn ? clock.today : lease.startsOn);
  if (addedOn < lease.startsOn) {
    throw badInput("addedOn", `the lease starts on ${lease.startsOn}`);
  }
  if (lease.endsOn && addedOn > lease.endsOn) throw leaseState(`The lease ends on ${lease.endsOn}`);
  await insertTrucks(tx, actor, id, input.truckIds, addedOn);
  await assertAlone(tx, id);
  await tx.update(carrierLease).set({ updatedAt: new Date() }).where(eq(carrierLease.id, id));
  for (const truckId of new Set(input.truckIds)) event(tx, actor, "truck_added", id, { truckId, addedOn });
  return findLease(tx, id, clock);
}

// Takes a truck off from removedOn, or on another day than was said before. On
// the day it was added, it was never on.
export async function removeTruck(
  tx: Tx,
  actor: SignedIn,
  id: string,
  entryId: string,
  removedOn: string | undefined,
  clock: LeaseClock,
): Promise<LeaseRecord | undefined> {
  await lockFleet(tx);
  const lease = await lockLease(tx, id);
  if (!lease) return undefined;
  const [entry] = await tx
    .select()
    .from(carrierLeaseTruck)
    .where(and(eq(carrierLeaseTruck.id, entryId), eq(carrierLeaseTruck.leaseId, id)));
  if (!entry) return undefined;
  if (
    entry.removedOn &&
    (removedOn === undefined ? entry.removedOn <= clock.today : removedOn === entry.removedOn)
  ) {
    throw leaseState(`Already taken off on ${entry.removedOn}`);
  }
  // One that is yet to go on is taken off as if it never was.
  const day = removedOn ?? (clock.today > entry.addedOn ? clock.today : entry.addedOn);
  if (day < entry.addedOn) throw badInput("removedOn", `must be on or after addedOn (${entry.addedOn})`);
  if (day === entry.addedOn) {
    await tx.delete(carrierLeaseTruck).where(eq(carrierLeaseTruck.id, entryId));
  } else {
    await tx.update(carrierLeaseTruck).set({ removedOn: day }).where(eq(carrierLeaseTruck.id, entryId));
  }
  await tx.update(carrierLease).set({ updatedAt: new Date() }).where(eq(carrierLease.id, id));
  // A later day than before may be one it is on another lease.
  await assertAlone(tx, id);
  event(tx, actor, "truck_removed", id, { truckId: entry.truckId, addedOn: entry.addedOn, removedOn: day });
  return findLease(tx, id, clock);
}

// ---- the daily scan ----

// Leases that trucks are on and that have a last day, for a reminder. One that
// a lease to the same carrier follows the next day has been renewed.
export async function leasesToScan(
  db: Pick<Tx, "select">,
): Promise<Array<{ id: string; carrierName: string; endsOn: string }>> {
  const rows = await db
    .select({ id: carrierLease.id, carrierName: customer.name, endsOn: carrierLease.endsOn })
    .from(carrierLease)
    .innerJoin(customer, eq(customer.id, carrierLease.carrierId))
    .where(
      and(
        isNull(carrierLease.archivedAt),
        isNotNull(carrierLease.endsOn),
        sql`exists (select 1 from carrier_lease_truck t join truck k on k.id = t.truck_id
          where t.lease_id = "carrier_lease"."id" and k.archived_at is null
            and (t.removed_on is null or t.removed_on > "carrier_lease"."ends_on")
            and not exists (select 1 from carrier_lease nl join carrier_lease_truck nt on nt.lease_id = nl.id
              where nt.truck_id = t.truck_id and nl.carrier_id = "carrier_lease"."carrier_id"
                and nl.archived_at is null
                and nl.starts_on <= "carrier_lease"."ends_on" + 1
                and (nl.ends_on is null or nl.ends_on > "carrier_lease"."ends_on")
                and nt.added_on <= "carrier_lease"."ends_on" + 1
                and (nt.removed_on is null or nt.removed_on > "carrier_lease"."ends_on" + 1)))`,
      ),
    );
  return rows.map((r) => ({ ...r, endsOn: r.endsOn as string }));
}
