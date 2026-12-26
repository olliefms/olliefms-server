import { and, asc, desc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { crewOf } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type DefectStatus,
  document,
  documentLink,
  inspectionDefect,
  inspectionReport,
  inspectionUnit,
  type MaintenanceCategory,
  maintenanceDefect,
  maintenanceDefectAck,
  trailer,
  truck,
  truckSeat,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { lockFleet } from "../fleet/common.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { defectState, Problem } from "../http/problems.js";
import { limitRecent } from "../http/recentLimit.js";
import { raiseNotification } from "../notifications/raise.js";
import { holdOutOfService, releaseOutOfService, type Unit } from "./store.js";

// Defects drivers and truck devices report on their own equipment (decision
// MA6, docs/STATE_MACHINES.md section 40), alone or on a whole inspection
// report (src/inspections/). A defect is open until a maintenance record names it
// (scheduled), and resolved when that record is completed or the office
// closes it as needing no repair (49 CFR 396.11(a)(3)). An unsafe one takes
// its unit out of service at once. The next driver acknowledges open ones
// (396.13(b)). Writes take the fleet lock first (they may change a unit).

export const DEFECT_KIND = "maintenance_defect" as const;

export type DefectRow = typeof maintenanceDefect.$inferSelect;
export type DefectRecord = DefectRow & {
  unitNumber: string;
  documentIds: string[];
  acknowledgements: Array<{ principalId: string; driverId: string | null; at: Date }>;
  // The inspection reports that list it, first to last.
  inspectionIds: string[];
};

// What the caller drives now: a device's truck, or the truck a driver is
// seated in, and the trailers hooked to it front to back.
export type OwnEquipment = { truckId: string | null; trailerIds: string[]; driverIds: string[] };

export async function ownEquipment(db: Pick<Tx, "select">, p: SignedIn): Promise<OwnEquipment> {
  let truckId: string | null = null;
  if (p.kind === "device") truckId = p.truckId;
  else if (p.driverProfileId) {
    const [seat] = await db
      .select({ truckId: truckSeat.truckId })
      .from(truckSeat)
      .where(and(eq(truckSeat.driverId, p.driverProfileId), isNull(truckSeat.unseatedAt)));
    truckId = seat?.truckId ?? null;
  }
  if (!truckId) return { truckId: null, trailerIds: [], driverIds: p.kind === "device" ? [] : ownDriver(p) };
  const crew = (await crewOf(db, [truckId])).get(truckId);
  return {
    truckId,
    trailerIds: crew?.trailerIds ?? [],
    driverIds: p.kind === "device" ? (crew?.driverIds ?? []) : ownDriver(p),
  };
}

const ownDriver = (p: SignedIn) => (p.kind !== "device" && p.driverProfileId ? [p.driverProfileId] : []);

export const unitOfDefect = (row: Pick<DefectRow, "truckId" | "trailerId">): Unit =>
  row.truckId ? { kind: "truck", id: row.truckId } : { kind: "trailer", id: row.trailerId as string };

// Whether a defect is on the caller's equipment now.
export const onOwnEquipment = (own: OwnEquipment, row: Pick<DefectRow, "truckId" | "trailerId">) =>
  row.truckId ? row.truckId === own.truckId : own.trailerIds.includes(row.trailerId as string);

const unavailable = (path: string, detail: string) =>
  new Problem(422, "link-unavailable", "Unprocessable Content", detail, {
    errors: [{ path, message: detail }],
  });

const event = (tx: Tx, actor: SignedIn, type: string, id: string, payload: Record<string, unknown>) =>
  writeEvent(tx, { type: `${DEFECT_KIND}.${type}`, entityKind: DEFECT_KIND, entityId: id, actor, payload });

async function unitNumberOf(db: Pick<Tx, "select">, unit: Unit) {
  const t = unit.kind === "truck" ? truck : trailer;
  const [row] = await db.select({ n: t.unitNumber }).from(t).where(eq(t.id, unit.id));
  return row?.n ?? "";
}

async function decorate(db: Pick<Tx, "select">, rows: DefectRow[]): Promise<DefectRecord[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const links = await db
    .select({ defectId: documentLink.defectId, documentId: documentLink.documentId })
    .from(documentLink)
    .innerJoin(document, eq(document.id, documentLink.documentId))
    .where(and(inArray(documentLink.defectId, ids), isNull(document.archivedAt)))
    .orderBy(asc(documentLink.documentId));
  const acks = await db
    .select()
    .from(maintenanceDefectAck)
    .where(inArray(maintenanceDefectAck.defectId, ids))
    .orderBy(asc(maintenanceDefectAck.acknowledgedAt));
  const inspections = await db
    .select({ defectId: inspectionDefect.defectId, reportId: inspectionUnit.reportId })
    .from(inspectionDefect)
    .innerJoin(inspectionUnit, eq(inspectionUnit.id, inspectionDefect.unitId))
    .innerJoin(inspectionReport, eq(inspectionReport.id, inspectionUnit.reportId))
    .where(inArray(inspectionDefect.defectId, ids))
    .orderBy(asc(inspectionReport.inspectedAt), asc(inspectionReport.id));
  const numbers = new Map<string, string>();
  const truckIds = rows.flatMap((r) => (r.truckId ? [r.truckId] : []));
  const trailerIds = rows.flatMap((r) => (r.trailerId ? [r.trailerId] : []));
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
  return rows.map((r) => ({
    ...r,
    unitNumber: numbers.get((r.truckId ?? r.trailerId) as string) ?? "",
    documentIds: links.filter((l) => l.defectId === r.id).map((l) => l.documentId),
    acknowledgements: acks
      .filter((a) => a.defectId === r.id)
      .map((a) => ({ principalId: a.principalId, driverId: a.driverId, at: a.acknowledgedAt })),
    inspectionIds: inspections.filter((i) => i.defectId === r.id).map((i) => i.reportId),
  }));
}

export async function findDefect(db: Pick<Tx, "select">, id: string): Promise<DefectRecord | undefined> {
  const rows = await db.select().from(maintenanceDefect).where(eq(maintenanceDefect.id, id));
  return (await decorate(db, rows))[0];
}

export async function findDefects(db: Pick<Tx, "select">, ids: string[]): Promise<DefectRecord[]> {
  if (!ids.length) return [];
  return decorate(db, await db.select().from(maintenanceDefect).where(inArray(maintenanceDefect.id, ids)));
}

export type DefectQuery = Paging & {
  after?: string | undefined;
  status?: DefectStatus | undefined;
  // open or scheduled.
  unresolved?: boolean | undefined;
  unsafe?: boolean | undefined;
  truckId?: string | undefined;
  trailerId?: string | undefined;
  maintenanceId?: string | undefined;
};

// Oldest first, by id.
export async function listDefects(db: Pick<Tx, "select">, q: DefectQuery): Promise<Listed<DefectRecord>> {
  const filters = and(
    q.status ? eq(maintenanceDefect.status, q.status) : undefined,
    q.unresolved ? ne(maintenanceDefect.status, "resolved") : undefined,
    q.unsafe === undefined ? undefined : eq(maintenanceDefect.unsafe, q.unsafe),
    q.truckId ? eq(maintenanceDefect.truckId, q.truckId) : undefined,
    q.trailerId ? eq(maintenanceDefect.trailerId, q.trailerId) : undefined,
    q.maintenanceId ? eq(maintenanceDefect.maintenanceId, q.maintenanceId) : undefined,
  );
  const rows = await db
    .select()
    .from(maintenanceDefect)
    .where(and(filters, q.after ? gt(maintenanceDefect.id, q.after) : undefined))
    .orderBy(asc(maintenanceDefect.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await decorate(db, rows), total: await countOf(db, q, maintenanceDefect, filters) };
}

// The defects not yet resolved on these units, newest first: what a driver
// taking the equipment over sees (ME2).
export async function openDefectsOn(db: Pick<Tx, "select">, truckIds: string[], trailerIds: string[]) {
  if (!truckIds.length && !trailerIds.length) return [];
  const rows = await db
    .select()
    .from(maintenanceDefect)
    .where(
      and(
        ne(maintenanceDefect.status, "resolved"),
        or(
          truckIds.length ? inArray(maintenanceDefect.truckId, truckIds) : undefined,
          trailerIds.length ? inArray(maintenanceDefect.trailerId, trailerIds) : undefined,
        ),
      ),
    )
    .orderBy(desc(maintenanceDefect.reportedAt));
  return decorate(db, rows);
}

export type DefectInput = {
  truckId?: string | undefined;
  trailerId?: string | undefined;
  category: MaintenanceCategory;
  description: string;
  unsafe?: boolean | undefined;
  odometer?: number | null | undefined;
  documentIds?: string[] | undefined;
};

export type DefectWriter = {
  actor: SignedIn;
  mayAttach: (tx: Tx, documentId: string) => Promise<boolean>;
};

// A driver or device reports a defect on its truck or a trailer hooked to it
// now (the office, holding maintenance:write, on any unit). Unsafe: the unit
// goes out of service at once. maintenance.defect_reported tells the office.
// Room for a bad inspection of a truck and its trailers.
export const DEFECTS_PER_HOUR = 30;

export async function reportDefect(
  tx: Tx,
  w: DefectWriter,
  input: DefectInput,
  anyUnit: boolean,
  now = new Date(),
): Promise<DefectRecord> {
  // Each tells the whole shop.
  if (!anyUnit) {
    await limitRecent(tx, {
      key: `defect:${w.actor.principalId}`,
      what: "defects from one reporter",
      max: DEFECTS_PER_HOUR,
      seconds: 3600,
      made: sql`select created_at as at from ${maintenanceDefect}
        where reported_by = ${w.actor.principalId}`,
    });
  }
  await lockFleet(tx);
  if ((input.truckId === undefined) === (input.trailerId === undefined)) {
    throw new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
      errors: [{ path: "truckId", message: "name exactly one of truckId and trailerId" }],
    });
  }
  const unit: Unit = input.truckId
    ? { kind: "truck", id: input.truckId }
    : { kind: "trailer", id: input.trailerId as string };
  const field = unit.kind === "truck" ? "truckId" : "trailerId";
  const own = await ownEquipment(tx, w.actor);
  const t = unit.kind === "truck" ? truck : trailer;
  const [u] = await tx.select({ archivedAt: t.archivedAt }).from(t).where(eq(t.id, unit.id));
  if (!u || u.archivedAt) throw unavailable(field, `No ${unit.kind} ${unit.id}`);
  if (
    !anyUnit &&
    !onOwnEquipment(own, { truckId: input.truckId ?? null, trailerId: input.trailerId ?? null })
  ) {
    throw unavailable(
      field,
      unit.kind === "truck" ? "Not the truck you are in" : "Not a trailer hooked to the truck you are in",
    );
  }
  const created = await recordDefect(
    tx,
    w,
    unit,
    {
      category: input.category,
      description: input.description,
      unsafe: input.unsafe === true,
      odometer: input.odometer ?? null,
      documentIds: input.documentIds ?? [],
      driverIds: own.driverIds,
      reportedAt: now,
    },
    now,
  );
  const unitNumber = await unitNumberOf(tx, unit);
  raiseNotification(tx, {
    type: "maintenance.defect_reported",
    entity: { kind: DEFECT_KIND, id: created.id },
    data: {
      defectId: created.id,
      unitKind: unit.kind,
      unitId: unit.id,
      subject: `${unit.kind === "truck" ? "Truck" : "Trailer"} ${unitNumber}`,
      category: created.category,
      description: created.description.slice(0, 200),
      unsafe: created.unsafe,
    },
    target: { kind: "holders" },
    key: `maintenance.defect_reported:${created.id}`,
  });
  return (await findDefect(tx, created.id)) as DefectRecord;
}

// Links photos and papers the writer may read to a defect. late: what is sent
// was signed without signal, so one gone since is left out, not refused.
export async function attachToDefect(tx: Tx, w: DefectWriter, defectId: string, ids: string[], late = false) {
  for (const documentId of new Set(ids)) {
    const [doc] = await tx
      .select({ archivedAt: document.archivedAt })
      .from(document)
      .where(eq(document.id, documentId));
    if (!doc || doc.archivedAt !== null || !(await w.mayAttach(tx, documentId))) {
      if (late) continue;
      throw unavailable("documentIds", `No document ${documentId}`);
    }
    await tx.insert(documentLink).values({ documentId, defectId }).onConflictDoNothing();
  }
}

// Takes a defect's unit out of service for it, unless it is out already. An
// archived one too, so that it is not restored fit to drive. Returns whether it did.
export async function holdForDefect(tx: Tx, actor: SignedIn, defect: DefectRow, now: Date): Promise<boolean> {
  const setAt = await holdOutOfService(tx, actor, unitOfDefect(defect), defect.description, now, "Defect");
  if (!setAt) return false;
  await tx
    .update(maintenanceDefect)
    .set({ outOfServiceSetAt: setAt })
    .where(eq(maintenanceDefect.id, defect.id));
  return true;
}

// Writes one new defect with its event, and takes the unit out of service
// when it is unsafe. The caller holds the fleet lock, has checked the unit,
// and tells the office.
export async function recordDefect(
  tx: Tx,
  w: DefectWriter,
  unit: Unit,
  d: {
    category: MaintenanceCategory;
    description: string;
    unsafe: boolean;
    odometer: number | null;
    documentIds: string[];
    driverIds: string[];
    reportedAt: Date;
    repeatOfId?: string | undefined;
    // The inspection report that found it.
    inspectionId?: string | undefined;
  },
  now: Date,
): Promise<DefectRow> {
  const [created] = await tx
    .insert(maintenanceDefect)
    .values({
      truckId: unit.kind === "truck" ? unit.id : null,
      trailerId: unit.kind === "trailer" ? unit.id : null,
      category: d.category,
      description: d.description,
      unsafe: d.unsafe,
      odometer: d.odometer,
      reportedAt: d.reportedAt,
      reportedBy: w.actor.principalId,
      reportedByDriverIds: d.driverIds,
      repeatOfId: d.repeatOfId ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!created) throw new Error("recordDefect: insert returned no row");
  await attachToDefect(tx, w, created.id, d.documentIds, d.inspectionId !== undefined);
  if (created.unsafe) await holdForDefect(tx, w.actor, created, now);
  event(tx, w.actor, "reported", created.id, {
    truckId: created.truckId,
    trailerId: created.trailerId,
    category: created.category,
    unsafe: created.unsafe,
    driverIds: d.driverIds,
    ...(d.repeatOfId ? { repeatOfId: d.repeatOfId } : {}),
    ...(d.inspectionId ? { inspectionId: d.inspectionId } : {}),
  });
  return created;
}

// A defect thought safe to drive with was found unsafe by a later inspection.
export async function markUnsafe(
  tx: Tx,
  actor: SignedIn,
  defect: DefectRow,
  inspectionId: string,
  now: Date,
): Promise<boolean> {
  await tx
    .update(maintenanceDefect)
    .set({ unsafe: true, updatedAt: now })
    .where(eq(maintenanceDefect.id, defect.id));
  const held = await holdForDefect(tx, actor, defect, now);
  event(tx, actor, "marked_unsafe", defect.id, { inspectionId });
  return held;
}

export const acknowledged = (tx: Tx, actor: SignedIn, id: string, driverIds: string[]) =>
  event(tx, actor, "acknowledged", id, { driverIds });

// The caller saw an open defect on equipment they drive (396.13(b)). Once per
// person; again changes nothing.
export async function acknowledgeDefect(
  tx: Tx,
  actor: SignedIn,
  id: string,
  now = new Date(),
): Promise<DefectRecord | undefined> {
  const [row] = await tx.select().from(maintenanceDefect).where(eq(maintenanceDefect.id, id)).for("share");
  if (!row) return undefined;
  const own = await ownEquipment(tx, actor);
  if (!onOwnEquipment(own, row)) return undefined;
  const inserted = await tx
    .insert(maintenanceDefectAck)
    .values({
      defectId: id,
      principalId: actor.principalId,
      driverId: own.driverIds[0] ?? null,
      acknowledgedAt: now,
    })
    .onConflictDoNothing({
      target: [
        maintenanceDefectAck.tenantId,
        maintenanceDefectAck.defectId,
        maintenanceDefectAck.principalId,
      ],
    })
    .returning({ id: maintenanceDefectAck.id });
  if (inserted.length) acknowledged(tx, actor, id, own.driverIds);
  return findDefect(tx, id);
}

// The office closes a defect as needing no repair, saying why (396.11(a)(3)).
// The unit goes back in service if the defect took it out and nobody changed
// the flag since. A resolved defect is left as it is.
export async function closeDefect(
  tx: Tx,
  actor: SignedIn,
  id: string,
  note: string,
  now = new Date(),
): Promise<DefectRecord | undefined> {
  await lockFleet(tx);
  const [before] = await tx
    .select()
    .from(maintenanceDefect)
    .where(eq(maintenanceDefect.id, id))
    .for("update");
  if (!before) return undefined;
  const was = (await findDefect(tx, id)) as DefectRecord;
  if (before.status === "resolved") return was;
  if (before.status === "scheduled") {
    throw defectState("A maintenance record repairs this defect; take it off the record first");
  }
  await releaseOutOfService(tx, actor, before, now);
  await tx
    .update(maintenanceDefect)
    .set({
      resolvedAt: now,
      resolvedBy: actor.principalId,
      resolution: "no_repair_needed",
      resolutionNote: note,
      outOfServiceSetAt: null,
      updatedAt: now,
    })
    .where(eq(maintenanceDefect.id, id));
  const record = (await findDefect(tx, id)) as DefectRecord;
  event(tx, actor, "resolved", id, changePayload(DEFECT_KIND, was, record, ["status", "resolution"]));
  return record;
}
