import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { createTrailer, crewOf, setTrailers, trailerOwnerKeySql } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { type TrailerOwnership, trailer, trailerHitch, truck } from "../db/schema/index.js";
import { lockFleet } from "../fleet/common.js";
import { assetUnavailable, Problem } from "../http/problems.js";
import { ownEquipment } from "../maintenance/defects.js";
import { raiseNotification } from "../notifications/raise.js";
import { followTrucks, truckPullsOnTrip } from "../trips/store.js";

// A driver or truck device hooks and drops trailers on its own truck (decision
// ME3). It writes the same hitch history the office writes (setTrailers),
// credited to the caller, and the truck's trips take the new trailers
// (docs/design/trip-trailers.md). A trailer the fleet has never recorded is added while
// hooking it (a Landstar BCO hooking a Landstar trailer), marked for the
// office to check. A trailer the records place on another truck is hooked
// anyway (records lag the yard); dispatch is told it moved.

export type HookItem =
  | { trailerId: string }
  | {
      unitNumber: string;
      ownerName?: string | null | undefined;
      ownership?: Exclude<TrailerOwnership, "fleet"> | undefined;
      type?: string | undefined;
      plate?: string | null | undefined;
      plateState?: string | null | undefined;
    };

const noTruck = () =>
  new Problem(
    409,
    "no-equipment",
    "Conflict",
    "You are not seated in a truck; ask dispatch to seat you first",
  );

const badInput = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path, message }],
  });

// The trailers a caller may see and hook: any, but in a demo company
// (src/demo/codes.ts) not one that another visitor added or was given, as
// strangers don't read each other's words there.
const notAnotherVisitors = (principalId: string) => sql`(
  ${trailer.addedBy} = ${principalId}
  or (${trailer.addedBy} is null and not exists (
    select 1 from demo_truck d where d.trailer_id = ${trailer.id} and d.device_id <> ${principalId}))
  or not exists (select 1 from tenant where tenant.id = ollie_current_tenant() and tenant.demo))`;

// The trailer an item names: by id, or by unit number and owner, created
// when nothing matches. A unit number is unique per owner (issue #88), so the
// fleet's trailer 1234 and Landstar's trailer 1234 are two trailers. With no
// owner given the number means the fleet's own, or the only trailer recorded
// by that number; when several owners have one, the driver names the owner.
async function resolveItem(
  tx: Tx,
  actor: SignedIn,
  item: HookItem,
  i: number,
  added: Array<{ id: string; unitNumber: string; ownerName: string | null }>,
  now: Date,
): Promise<string> {
  if ("trailerId" in item) {
    const [hidden] = await tx
      .select({ id: trailer.id })
      .from(trailer)
      .where(and(eq(trailer.id, item.trailerId), sql`not ${notAnotherVisitors(actor.principalId)}`));
    if (hidden) throw badInput(`trailers.${i}.trailerId`, "No such trailer");
    return item.trailerId;
  }
  const unit = item.unitNumber.trim();
  const owner = item.ownerName?.trim() || null;
  const found = await tx
    .select({ id: trailer.id, ownerKey: trailerOwnerKeySql, ownerName: trailer.ownerName })
    .from(trailer)
    .where(
      and(
        eq(sql`lower(${trailer.unitNumber})`, unit.toLowerCase()),
        isNull(trailer.archivedAt),
        notAnotherVisitors(actor.principalId),
        owner === null ? undefined : eq(trailerOwnerKeySql, owner.toLowerCase()),
      ),
    )
    .orderBy(asc(trailer.id));
  if (owner !== null) {
    if (found[0]) return found[0].id;
  } else {
    const fleetOwn = found.find((f) => f.ownerKey === "");
    if (fleetOwn) return fleetOwn.id;
    if (found.length === 1 && found[0]) return found[0].id;
    if (found.length > 1) {
      const owners = found.map((f) => f.ownerName ?? "unnamed").join(", ");
      throw badInput(
        `trailers.${i}`,
        `Trailer ${unit} is recorded for more than one owner (${owners}): give ownerName or trailerId`,
      );
    }
  }
  if (!owner || !item.ownership || !item.type) {
    throw badInput(
      `trailers.${i}`,
      `No trailer ${unit} is recorded: give ownerName, ownership and type to add it`,
    );
  }
  const created = await createTrailer(
    tx,
    actor,
    {
      unitNumber: unit,
      type: item.type,
      ownership: item.ownership,
      ownerName: owner,
      plate: item.plate ?? null,
      plateState: item.plateState ?? null,
    },
    now,
  );
  await tx
    .update(trailer)
    .set({ addedBy: actor.principalId, needsReview: true })
    .where(eq(trailer.id, created.id));
  added.push({ id: created.id, unitNumber: created.unitNumber, ownerName: owner });
  return created.id;
}

// Sets the trailers on the caller's truck, front to back.
export async function hookOwnTrailers(
  tx: Tx,
  actor: SignedIn,
  items: HookItem[],
  dropFacilityId: string | undefined,
  now = new Date(),
) {
  await lockFleet(tx);
  const own = await ownEquipment(tx, actor);
  if (!own.truckId) throw noTruck();
  const truckId = own.truckId;
  const added: Array<{ id: string; unitNumber: string; ownerName: string | null }> = [];
  const ids: string[] = [];
  for (const [i, item] of items.entries()) ids.push(await resolveItem(tx, actor, item, i, added, now));
  const wanted = [...new Set(ids)];
  const before = (await crewOf(tx, [truckId])).get(truckId)?.trailerIds ?? [];
  // A driver never hooks a trailer that is out of service (an archived one
  // setTrailers refuses). One already on the truck may stay in the list: it
  // must not hold up dropping or hooking the others.
  const hooking = wanted.filter((id) => !before.includes(id));
  if (hooking.length) {
    const out = await tx
      .select({ unitNumber: trailer.unitNumber })
      .from(trailer)
      .where(and(inArray(trailer.id, hooking), sql`${trailer.outOfServiceAt} is not null`));
    if (out[0]) throw assetUnavailable(`Trailer ${out[0].unitNumber} is out of service`);
  }
  // Where each wanted trailer is hooked now, to tell dispatch of a move.
  const elsewhere = wanted.length
    ? await tx
        .select({ trailerId: trailerHitch.trailerId, truckId: trailerHitch.truckId })
        .from(trailerHitch)
        .where(
          and(
            inArray(trailerHitch.trailerId, wanted),
            isNull(trailerHitch.droppedAt),
            ne(trailerHitch.truckId, truckId),
          ),
        )
    : [];
  const after = await setTrailers(tx, actor, truckId, wanted, { dropFacilityId }, now);
  if (!after) throw noTruck();
  if (before.join() !== after.trailerIds.join()) {
    await truckPullsOnTrip(tx, actor, truckId, before, after.trailerIds, now);
    await followTrucks(tx, actor, truckId, after.trailerIds, now);
  }
  const numbers = new Map<string, string>();
  const truckIds = [truckId, ...elsewhere.map((e) => e.truckId)];
  for (const t of await tx
    .select({ id: truck.id, n: truck.unitNumber })
    .from(truck)
    .where(inArray(truck.id, truckIds)))
    numbers.set(t.id, t.n);
  // Number and owner: the same number may be on another owner's trailer.
  const trailerNumbers = new Map<string, { n: string; owner: string | null }>();
  if (wanted.length)
    for (const t of await tx
      .select({
        id: trailer.id,
        n: trailer.unitNumber,
        ownership: trailer.ownership,
        owner: trailer.ownerName,
      })
      .from(trailer)
      .where(inArray(trailer.id, wanted)))
      trailerNumbers.set(t.id, { n: t.n, owner: t.ownership === "fleet" ? null : t.owner });
  for (const a of added) {
    raiseNotification(tx, {
      type: "trailer.added_by_driver",
      entity: { kind: "trailer", id: a.id },
      data: {
        trailerId: a.id,
        unitNumber: a.unitNumber,
        ownerName: a.ownerName,
        truckNumber: numbers.get(truckId),
      },
      target: { kind: "holders" },
      key: `trailer.added_by_driver:${a.id}`,
    });
  }
  for (const e of elsewhere) {
    raiseNotification(tx, {
      type: "trailer.moved_by_driver",
      entity: { kind: "trailer", id: e.trailerId },
      data: {
        trailerId: e.trailerId,
        unitNumber: trailerNumbers.get(e.trailerId)?.n,
        ownerName: trailerNumbers.get(e.trailerId)?.owner ?? null,
        truckNumber: numbers.get(truckId),
        fromTruckNumber: numbers.get(e.truckId),
      },
      target: { kind: "holders" },
      key: `trailer.moved_by_driver:${e.trailerId}:${now.getTime()}`,
    });
  }
  return { truckId, trailerIds: after.trailerIds, added: added.map((a) => a.id) };
}

// Trailers a driver may hook, by unit number (prefix, case ignored): the
// fleet's own that are not hooked, and other owners' trailers the fleet has
// recorded before. Each with where it was last dropped. Archived and
// out-of-service trailers are left out.
export async function availableTrailers(
  db: Pick<Tx, "select">,
  principalId: string,
  unit: string | undefined,
  limit: number,
) {
  const prefix = (unit ?? "").trim().toLowerCase();
  const rows = await db
    .select({
      id: trailer.id,
      unitNumber: trailer.unitNumber,
      type: trailer.type,
      ownership: trailer.ownership,
      ownerName: trailer.ownerName,
      plate: trailer.plate,
      plateState: trailer.plateState,
    })
    .from(trailer)
    .where(
      and(
        isNull(trailer.archivedAt),
        sql`${trailer.outOfServiceAt} is null`,
        notAnotherVisitors(principalId),
        prefix
          ? sql`lower(${trailer.unitNumber}) like ${`${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`}`
          : undefined,
        sql`not exists (select 1 from trailer_hitch h where h.trailer_id = ${trailer.id} and h.dropped_at is null)`,
      ),
    )
    .orderBy(asc(sql`lower(${trailer.unitNumber})`), asc(trailerOwnerKeySql), asc(trailer.id))
    .limit(limit);
  if (!rows.length) return [];
  const last = await db
    .select({
      trailerId: trailerHitch.trailerId,
      droppedAt: trailerHitch.droppedAt,
      droppedFacilityId: trailerHitch.droppedFacilityId,
    })
    .from(trailerHitch)
    .where(
      and(
        inArray(
          trailerHitch.trailerId,
          rows.map((r) => r.id),
        ),
        sql`${trailerHitch.id} = (select h.id from trailer_hitch h where h.trailer_id = "trailer_hitch"."trailer_id"
          order by h.hooked_at desc, h.id desc limit 1)`,
      ),
    );
  return rows.map((r) => {
    const h = last.find((x) => x.trailerId === r.id);
    return {
      ...r,
      droppedAt: h?.droppedAt ?? null,
      droppedFacilityId: h?.droppedFacilityId ?? null,
    };
  });
}
