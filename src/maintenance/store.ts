import { and, asc, eq, gt, gte, inArray, lte, ne } from "drizzle-orm";
import { updateTrailer, updateTruck } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  document,
  documentLink,
  expense,
  facility,
  type MaintenanceCategory,
  type MaintenanceStatus,
  maintenanceAssignment,
  maintenanceDefect,
  maintenanceProgram,
  maintenanceRecord,
  maintenanceService,
  trailer,
  truck,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { fleetToday, lockFleet } from "../fleet/common.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { maintenanceInUse, maintenanceState, Problem } from "../http/problems.js";
import { cents } from "../loads/store.js";

// Every write to maintenance records (docs/STATE_MACHINES.md section 39). A
// record is one job on one truck or one trailer: open, then in progress,
// then completed or cancelled (decision MA1). Its money is on the expenses
// that name it (MA3). Opening it may put its unit out of service, and
// finishing it puts the unit back if nobody changed the flag since (MA4);
// completing an annual inspection moves the unit's inspection date on.
// Each write takes the fleet lock first (it may change a truck or trailer,
// src/assets/store.ts), then locks the record, and queues one event.

export const MAINTENANCE_KIND = "maintenance" as const;

export type MaintenanceRow = typeof maintenanceRecord.$inferSelect;
export type MaintenanceCosts = { approved: number; submitted: number; expenseIds: string[] };
export type MaintenanceRecordView = MaintenanceRow & {
  documentIds: string[];
  // The defects this job repairs (MA6).
  defectIds: string[];
  costs: MaintenanceCosts;
  unitNumber: string;
};

export type Unit = { kind: "truck" | "trailer"; id: string };
export const unitOf = (row: Pick<MaintenanceRow, "truckId" | "trailerId">): Unit =>
  row.truckId ? { kind: "truck", id: row.truckId } : { kind: "trailer", id: row.trailerId as string };

export type MaintenanceFields = {
  category?: MaintenanceCategory | undefined;
  systemCode?: string | null | undefined;
  description?: string | undefined;
  notes?: string | null | undefined;
  serviceId?: string | null | undefined;
  vendor?: string | null | undefined;
  facilityId?: string | null | undefined;
  workOrderRef?: string | null | undefined;
  odometer?: number | null | undefined;
  engineHours?: number | null | undefined;
  scheduledFor?: string | null | undefined;
  startedAt?: Date | null | undefined;
  annualInspection?: boolean | undefined;
  outOfService?: boolean | undefined;
  documentIds?: string[] | undefined;
  // The drivers' defects this job repairs; replaces the list.
  defectIds?: string[] | undefined;
};

export type MaintenanceInput = MaintenanceFields & {
  truckId?: string | undefined;
  trailerId?: string | undefined;
  category: MaintenanceCategory;
  description: string;
  // Recorded as already done (a log entry for past work).
  completion?: Completion | undefined;
};

export type Completion = {
  completedOn?: string | undefined;
  odometer?: number | null | undefined;
  engineHours?: number | null | undefined;
  // An annual inspection: the next one's date. Left out: a year on.
  nextInspectionDueOn?: string | undefined;
};

// Which documents the caller may attach (it can read them).
export type MaintenanceWriter = {
  actor: SignedIn;
  mayAttach: (tx: Tx, documentId: string) => Promise<boolean>;
};

const badInput = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path, message }],
  });
const unavailable = (path: string, detail: string) =>
  new Problem(422, "link-unavailable", "Unprocessable Content", detail, {
    errors: [{ path, message: detail }],
  });

const hours = (v: number | null | undefined) =>
  v === undefined ? undefined : v === null ? null : v.toFixed(1);

const event = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated" | "completed" | "cancelled" | "reopened" | "deleted",
  id: string,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, {
    type: `${MAINTENANCE_KIND}.${type}`,
    entityKind: MAINTENANCE_KIND,
    entityId: id,
    actor,
    payload,
  });

async function lockRecord(tx: Tx, id: string): Promise<MaintenanceRow | undefined> {
  const [row] = await tx.select().from(maintenanceRecord).where(eq(maintenanceRecord.id, id)).for("update");
  return row;
}

// The unit, locked for share so archiving it waits for this write.
async function unitRow(tx: Tx, unit: Unit) {
  const t = unit.kind === "truck" ? truck : trailer;
  const [row] = await tx
    .select({
      id: t.id,
      unitNumber: t.unitNumber,
      archivedAt: t.archivedAt,
      outOfServiceAt: t.outOfServiceAt,
    })
    .from(t)
    .where(eq(t.id, unit.id));
  return row;
}

// A service may be named only on a unit in that service's (active) program.
async function checkService(tx: Tx, unit: Unit, serviceId: string) {
  const [row] = await tx
    .select({ id: maintenanceService.id })
    .from(maintenanceService)
    .innerJoin(maintenanceProgram, eq(maintenanceProgram.id, maintenanceService.programId))
    .innerJoin(maintenanceAssignment, eq(maintenanceAssignment.programId, maintenanceProgram.id))
    .where(
      and(
        eq(maintenanceService.id, serviceId),
        unit.kind === "truck"
          ? eq(maintenanceAssignment.truckId, unit.id)
          : eq(maintenanceAssignment.trailerId, unit.id),
      ),
    );
  if (!row) throw unavailable("serviceId", "No such service in a program this unit is in");
}

async function checkFacility(tx: Tx, facilityId: string) {
  const [row] = await tx.select({ id: facility.id }).from(facility).where(eq(facility.id, facilityId));
  if (!row) throw unavailable("facilityId", `No facility ${facilityId}`);
}

// Replace the record's documents with these (the expense receipts pattern):
// each must be one the caller can read and not archived.
async function setDocuments(tx: Tx, w: MaintenanceWriter, id: string, ids: string[]) {
  const wanted = [...new Set(ids)];
  for (const docId of wanted) {
    const [doc] = await tx
      .select({ archivedAt: document.archivedAt })
      .from(document)
      .where(eq(document.id, docId));
    if (!doc || doc.archivedAt !== null || !(await w.mayAttach(tx, docId))) {
      throw unavailable("documentIds", `No document ${docId}`);
    }
  }
  const current = await tx
    .select({ id: documentLink.id, documentId: documentLink.documentId })
    .from(documentLink)
    .where(eq(documentLink.maintenanceId, id));
  const gone = current.filter((l) => !wanted.includes(l.documentId)).map((l) => l.id);
  if (gone.length) await tx.delete(documentLink).where(inArray(documentLink.id, gone));
  const have = new Set(current.map((l) => l.documentId));
  const added = wanted.filter((d) => !have.has(d));
  if (added.length)
    await tx.insert(documentLink).values(added.map((documentId) => ({ documentId, maintenanceId: id })));
}

// ---- the unit's out-of-service flag (MA4) ----

const outReason = (description: string, prefix = "Maintenance") => {
  const text = `${prefix}: ${description}`;
  return text.length > 500 ? `${text.slice(0, 497)}...` : text;
};

const setUnit = (tx: Tx, actor: SignedIn, unit: Unit, patch: Parameters<typeof updateTruck>[3], now: Date) =>
  unit.kind === "truck"
    ? updateTruck(tx, actor, unit.id, patch, now)
    : updateTrailer(tx, actor, unit.id, patch as Parameters<typeof updateTrailer>[3], now);

// Puts the unit out of service for this record (or defect), unless it
// already is. Returns the moment it set it, or null when it was out already.
export async function holdOutOfService(
  tx: Tx,
  actor: SignedIn,
  unit: Unit,
  description: string,
  now: Date,
  prefix = "Maintenance",
) {
  const u = await unitRow(tx, unit);
  if (!u || u.outOfServiceAt !== null) return null;
  const after = await setUnit(
    tx,
    actor,
    unit,
    { outOfService: true, outOfServiceReason: outReason(description, prefix) },
    now,
  );
  return after?.outOfServiceAt ?? null;
}

// Puts the unit back in service if this record (or defect) took it out and
// nobody has changed the flag since. While another unsafe defect on it is not
// dealt with, the unit stays out and that defect holds it from then on.
export async function releaseOutOfService(
  tx: Tx,
  actor: SignedIn,
  row: Pick<MaintenanceRow, "id" | "truckId" | "trailerId" | "outOfServiceSetAt">,
  now: Date,
) {
  if (!row.outOfServiceSetAt) return;
  const unit = unitOf(row);
  const u = await unitRow(tx, unit);
  if (!u?.outOfServiceAt || u.outOfServiceAt.getTime() !== row.outOfServiceSetAt.getTime()) return;
  const [next] = await tx
    .select({ id: maintenanceDefect.id, description: maintenanceDefect.description })
    .from(maintenanceDefect)
    .where(
      and(
        unit.kind === "truck"
          ? eq(maintenanceDefect.truckId, unit.id)
          : eq(maintenanceDefect.trailerId, unit.id),
        eq(maintenanceDefect.unsafe, true),
        ne(maintenanceDefect.status, "resolved"),
        ne(maintenanceDefect.id, row.id),
      ),
    )
    .orderBy(asc(maintenanceDefect.id))
    .limit(1);
  if (!next) {
    await setUnit(tx, actor, unit, { outOfService: false }, now);
    return;
  }
  await setUnit(tx, actor, unit, { outOfServiceReason: outReason(next.description, "Defect") }, now);
  await tx
    .update(maintenanceDefect)
    .set({ outOfServiceSetAt: row.outOfServiceSetAt, updatedAt: now })
    .where(eq(maintenanceDefect.id, next.id));
}

// ---- the defects a job repairs (MA6) ----

const DEFECT_EVENT = "maintenance_defect" as const;

const defectEvent = (tx: Tx, actor: SignedIn, type: string, id: string, payload: Record<string, unknown>) =>
  writeEvent(tx, {
    type: `${DEFECT_EVENT}.${type}`,
    entityKind: DEFECT_EVENT,
    entityId: id,
    actor,
    payload,
  });

// Points these defects (on the record's unit, not resolved) at the record and
// the others it named back to open. Returns whether anything changed.
async function setDefects(tx: Tx, actor: SignedIn, row: MaintenanceRow, ids: string[], now: Date) {
  const wanted = [...new Set(ids)];
  const unitCol = row.truckId ? maintenanceDefect.truckId : maintenanceDefect.trailerId;
  const unitId = (row.truckId ?? row.trailerId) as string;
  if (wanted.length) {
    const found = await tx
      .select({ id: maintenanceDefect.id, unit: unitCol, status: maintenanceDefect.status })
      .from(maintenanceDefect)
      .where(inArray(maintenanceDefect.id, wanted))
      .for("update");
    for (const id of wanted) {
      const d = found.find((f) => f.id === id);
      if (!d || d.unit !== unitId) throw unavailable("defectIds", `No defect ${id} on this unit`);
      if (d.status === "resolved") throw unavailable("defectIds", `The defect ${id} is resolved`);
    }
  }
  const current = await tx
    .select({ id: maintenanceDefect.id })
    .from(maintenanceDefect)
    .where(and(eq(maintenanceDefect.maintenanceId, row.id), ne(maintenanceDefect.status, "resolved")));
  const gone = current.map((d) => d.id).filter((id) => !wanted.includes(id));
  const have = new Set(current.map((d) => d.id));
  const added = wanted.filter((id) => !have.has(id));
  if (gone.length) {
    await tx
      .update(maintenanceDefect)
      .set({ maintenanceId: null, updatedAt: now })
      .where(inArray(maintenanceDefect.id, gone));
  }
  if (added.length) {
    await tx
      .update(maintenanceDefect)
      .set({ maintenanceId: row.id, updatedAt: now })
      .where(inArray(maintenanceDefect.id, added));
  }
  for (const id of added) defectEvent(tx, actor, "scheduled", id, { maintenanceId: row.id });
  for (const id of gone) defectEvent(tx, actor, "unscheduled", id, { maintenanceId: row.id });
  return gone.length + added.length > 0;
}

// The record was completed: its defects are repaired, and any unit a defect
// took out of service goes back (unless someone changed the flag since).
async function resolveDefects(tx: Tx, actor: SignedIn, id: string, now: Date) {
  const open = await tx
    .select({ id: maintenanceDefect.id })
    .from(maintenanceDefect)
    .where(and(eq(maintenanceDefect.maintenanceId, id), ne(maintenanceDefect.status, "resolved")))
    .for("update");
  for (const { id: defectId } of open) {
    // Read again: the one before may have left the unit for this one to hold.
    const [d] = await tx.select().from(maintenanceDefect).where(eq(maintenanceDefect.id, defectId));
    if (!d) continue;
    await releaseOutOfService(tx, actor, d, now);
    await tx
      .update(maintenanceDefect)
      .set({
        resolvedAt: now,
        resolvedBy: actor.principalId,
        resolution: "repaired",
        outOfServiceSetAt: null,
        updatedAt: now,
      })
      .where(eq(maintenanceDefect.id, d.id));
    defectEvent(tx, actor, "resolved", d.id, { resolution: "repaired", maintenanceId: id });
  }
}

// The record was cancelled: its defects are open again.
async function releaseDefects(tx: Tx, actor: SignedIn, id: string, now: Date) {
  const open = await tx
    .update(maintenanceDefect)
    .set({ maintenanceId: null, updatedAt: now })
    .where(and(eq(maintenanceDefect.maintenanceId, id), ne(maintenanceDefect.status, "resolved")))
    .returning({ id: maintenanceDefect.id });
  for (const d of open) defectEvent(tx, actor, "unscheduled", d.id, { maintenanceId: id });
}

// The record was reopened after completion: the defects it repaired are
// scheduled again. A unit they took out of service stays in.
async function unresolveDefects(tx: Tx, actor: SignedIn, id: string, now: Date) {
  const back = await tx
    .update(maintenanceDefect)
    .set({ resolvedAt: null, resolvedBy: null, resolution: null, updatedAt: now })
    .where(and(eq(maintenanceDefect.maintenanceId, id), eq(maintenanceDefect.resolution, "repaired")))
    .returning({ id: maintenanceDefect.id });
  for (const d of back) defectEvent(tx, actor, "reopened", d.id, { maintenanceId: id });
}

// ---- writes ----

const COLUMNS = [
  "category",
  "systemCode",
  "description",
  "notes",
  "serviceId",
  "vendor",
  "facilityId",
  "workOrderRef",
  "odometer",
  "scheduledFor",
  "startedAt",
  "annualInspection",
] as const;

function columnsOf(input: MaintenanceFields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of COLUMNS) if (input[key] !== undefined) out[key] = input[key];
  const h = hours(input.engineHours);
  if (h !== undefined) out.engineHours = h;
  return out;
}

// The days to store beside the readings being set: a reading was taken on
// `on`, and one cleared has no day.
function readOn(set: Record<string, unknown>, on: { odometer: string; engineHours: string }) {
  const out: Record<string, string | null> = {};
  if (set.odometer !== undefined) out.odometerReadOn = set.odometer === null ? null : on.odometer;
  if (set.engineHours !== undefined) out.engineHoursReadOn = set.engineHours === null ? null : on.engineHours;
  return out;
}

// The days a record's readings count from now. The fallback for a row from
// before the days were kept is currentReadings' (due.ts): change both.
async function readDays(tx: Tx, row: MaintenanceRow) {
  const { startedAt, createdAt } = row;
  const counted =
    row.completedOn ?? (await fleetToday(tx, startedAt && startedAt < createdAt ? startedAt : createdAt));
  return { odometer: row.odometerReadOn ?? counted, engineHours: row.engineHoursReadOn ?? counted };
}

async function checkFields(tx: Tx, unit: Unit, f: MaintenanceFields) {
  if (f.serviceId) await checkService(tx, unit, f.serviceId);
  if (f.facilityId) await checkFacility(tx, f.facilityId);
}

// Open a maintenance job on a truck or trailer, or record one already done
// (completion). outOfService takes the unit out of service now.
export async function createMaintenance(
  tx: Tx,
  w: MaintenanceWriter,
  input: MaintenanceInput,
  now = new Date(),
): Promise<MaintenanceRecordView> {
  await lockFleet(tx);
  if ((input.truckId === undefined) === (input.trailerId === undefined)) {
    throw badInput("truckId", "name exactly one of truckId and trailerId");
  }
  const unit: Unit = input.truckId
    ? { kind: "truck", id: input.truckId }
    : { kind: "trailer", id: input.trailerId as string };
  const u = await unitRow(tx, unit);
  const field = unit.kind === "truck" ? "truckId" : "trailerId";
  if (!u) throw unavailable(field, `No ${unit.kind} ${unit.id}`);
  if (u.archivedAt) throw unavailable(field, `The ${unit.kind} is archived; restore it first`);
  if (input.annualInspection && input.category !== "inspection") {
    throw badInput("annualInspection", "an annual inspection is in the inspection category");
  }
  if (input.completion && input.outOfService) {
    throw badInput("outOfService", "work already done does not take the unit out of service");
  }
  await checkFields(tx, unit, input);
  const columns = columnsOf(input);
  // Work already done was read when it was done; else the reading is today's.
  const read = input.completion?.completedOn ?? (await fleetToday(tx, now));
  const [created] = await tx
    .insert(maintenanceRecord)
    .values({
      ...(columns as Partial<typeof maintenanceRecord.$inferInsert>),
      ...readOn(columns, { odometer: read, engineHours: read }),
      truckId: unit.kind === "truck" ? unit.id : null,
      trailerId: unit.kind === "trailer" ? unit.id : null,
      category: input.category,
      description: input.description,
      createdBy: w.actor.principalId,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: maintenanceRecord.id });
  if (!created) throw new Error("createMaintenance: insert returned no row");
  if (input.documentIds?.length) await setDocuments(tx, w, created.id, input.documentIds);
  if (input.defectIds?.length) {
    const [row] = await tx.select().from(maintenanceRecord).where(eq(maintenanceRecord.id, created.id));
    await setDefects(tx, w.actor, row as MaintenanceRow, input.defectIds, now);
  }
  if (input.outOfService) {
    const setAt = await holdOutOfService(tx, w.actor, unit, input.description, now);
    if (setAt) {
      await tx
        .update(maintenanceRecord)
        .set({ outOfServiceSetAt: setAt })
        .where(eq(maintenanceRecord.id, created.id));
    }
  }
  event(tx, w.actor, "created", created.id, {
    truckId: unit.kind === "truck" ? unit.id : null,
    trailerId: unit.kind === "trailer" ? unit.id : null,
    category: input.category,
    serviceId: input.serviceId ?? null,
    outOfService: input.outOfService === true,
    defectIds: input.defectIds ? [...new Set(input.defectIds)] : [],
  });
  if (input.completion) {
    return (await completeMaintenance(
      tx,
      w.actor,
      created.id,
      input.completion,
      now,
    )) as MaintenanceRecordView;
  }
  return (await findMaintenance(tx, created.id)) as MaintenanceRecordView;
}

// Change the fields named, and only those. outOfService true takes the unit
// out of service for this record (an open or in-progress one); false puts it
// back if this record took it out.
export async function updateMaintenance(
  tx: Tx,
  w: MaintenanceWriter,
  id: string,
  patch: MaintenanceFields,
  now = new Date(),
): Promise<MaintenanceRecordView | undefined> {
  await lockFleet(tx);
  const before = await lockRecord(tx, id);
  if (!before) return undefined;
  const was = (await findMaintenance(tx, id)) as MaintenanceRecordView;
  const unit = unitOf(before);
  const finished = before.status === "completed" || before.status === "cancelled";
  if (finished && (patch.startedAt !== undefined || patch.scheduledFor !== undefined)) {
    throw maintenanceState(`A ${before.status} record is not scheduled or started; reopen it first`);
  }
  if (finished && patch.outOfService === true) {
    throw maintenanceState(`A ${before.status} record does not take its unit out of service`);
  }
  const next = columnsOf(patch);
  const changed = Object.keys(next).filter((k) => {
    const old = (before as Record<string, unknown>)[k];
    const v = next[k];
    if (old instanceof Date && v instanceof Date) return old.getTime() !== v.getTime();
    return String(old ?? null) !== String(v ?? null);
  });
  const category = (next.category as MaintenanceCategory | undefined) ?? before.category;
  const annual = (next.annualInspection as boolean | undefined) ?? before.annualInspection;
  if (annual && category !== "inspection") {
    throw badInput("annualInspection", "an annual inspection is in the inspection category");
  }
  await checkFields(tx, unit, Object.fromEntries(changed.map((k) => [k, next[k]])) as MaintenanceFields);
  const docsChanged =
    patch.documentIds !== undefined &&
    [...new Set(patch.documentIds)].sort().join() !== [...was.documentIds].sort().join();
  const set: Record<string, unknown> = Object.fromEntries(changed.map((k) => [k, next[k]]));
  if (set.odometer !== undefined || set.engineHours !== undefined) {
    // On a job in hand a new reading is today's. On a finished one it corrects
    // the reading that was there, or adds the one from when it ended.
    const today = await fleetToday(tx, now);
    const kept = await readDays(tx, before);
    const ended =
      before.completedOn ?? (before.cancelledAt ? await fleetToday(tx, before.cancelledAt) : today);
    Object.assign(
      set,
      readOn(set, {
        odometer: !finished ? today : before.odometer === null ? ended : kept.odometer,
        engineHours: !finished ? today : before.engineHours === null ? ended : kept.engineHours,
      }),
    );
  }
  let outChanged = false;
  if (patch.outOfService === true && !before.outOfServiceSetAt) {
    const setAt = await holdOutOfService(
      tx,
      w.actor,
      unit,
      (next.description as string) ?? before.description,
      now,
    );
    if (setAt) {
      set.outOfServiceSetAt = setAt;
      outChanged = true;
    }
  } else if (patch.outOfService === false && before.outOfServiceSetAt) {
    await releaseOutOfService(tx, w.actor, before, now);
    set.outOfServiceSetAt = null;
    outChanged = true;
  }
  if (patch.defectIds !== undefined && finished) {
    throw maintenanceState(`A ${before.status} record takes no defects; reopen it first`);
  }
  const defectsChanged =
    patch.defectIds !== undefined &&
    [...new Set(patch.defectIds)].sort().join() !== [...was.defectIds].sort().join();
  if (!Object.keys(set).length && !docsChanged && !defectsChanged) return was;
  if (Object.keys(set).length || defectsChanged) {
    set.updatedAt = now;
    await tx.update(maintenanceRecord).set(set).where(eq(maintenanceRecord.id, id));
  }
  if (docsChanged && patch.documentIds) await setDocuments(tx, w, id, patch.documentIds);
  if (defectsChanged && patch.defectIds) await setDefects(tx, w.actor, before, patch.defectIds, now);
  const record = (await findMaintenance(tx, id)) as MaintenanceRecordView;
  const names = [
    ...changed,
    ...(docsChanged ? ["documentIds"] : []),
    ...(defectsChanged ? ["defectIds"] : []),
    ...(outChanged ? ["outOfService"] : []),
    ...(changed.includes("startedAt") ? ["status"] : []),
  ];
  event(tx, w.actor, "updated", id, changePayload(MAINTENANCE_KIND, was, record, names));
  return record;
}

const addYear = (day: string) => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  // 29 February moves to 28 February.
  const next = new Date(Date.UTC(y + 1, m - 1, d));
  if (next.getUTCMonth() !== m - 1) next.setUTCDate(0);
  return next.toISOString().slice(0, 10);
};

// Complete an open or in-progress job: on the day given (today where the
// fleet is, when left out), with the readings then. Its unit goes back in
// service if this record took it out; an annual inspection moves the unit's
// inspectionDueOn to a year on, or to the date given.
export async function completeMaintenance(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: Completion,
  now = new Date(),
): Promise<MaintenanceRecordView | undefined> {
  await lockFleet(tx);
  const before = await lockRecord(tx, id);
  if (!before) return undefined;
  const was = (await findMaintenance(tx, id)) as MaintenanceRecordView;
  if (before.status === "completed") return was;
  if (before.status === "cancelled")
    throw maintenanceState("A cancelled record is reopened before it is completed");
  const today = await fleetToday(tx, now);
  const completedOn = input.completedOn ?? today;
  if (completedOn > today) throw badInput("completedOn", "work is not completed in the future");
  if (input.nextInspectionDueOn !== undefined && !before.annualInspection) {
    throw badInput("nextInspectionDueOn", "only an annual inspection sets the next one's date");
  }
  if (input.nextInspectionDueOn !== undefined && input.nextInspectionDueOn <= completedOn) {
    throw badInput("nextInspectionDueOn", "the next inspection falls after this one");
  }
  const set: Record<string, unknown> = {
    completedOn,
    completedBy: actor.principalId,
    outOfServiceSetAt: null,
    updatedAt: now,
  };
  const names = ["status", "completed"];
  if (input.odometer !== undefined) {
    set.odometer = input.odometer;
    names.push("odometer");
  }
  if (input.engineHours !== undefined) {
    set.engineHours = hours(input.engineHours);
    names.push("engineHours");
  }
  // One already there keeps its day, or the day the work was done when that is
  // earlier: these are the readings then.
  const kept = await readDays(tx, before);
  const earlier = (day: string) => (day < completedOn ? day : completedOn);
  if (before.odometer !== null) set.odometerReadOn = earlier(kept.odometer);
  if (before.engineHours !== null) set.engineHoursReadOn = earlier(kept.engineHours);
  // One given now was read when the work was done.
  Object.assign(set, readOn(set, { odometer: completedOn, engineHours: completedOn }));
  await releaseOutOfService(tx, actor, before, now);
  if (before.outOfServiceSetAt) names.push("outOfService");
  if (before.annualInspection) {
    const due = input.nextInspectionDueOn ?? addYear(completedOn);
    await setUnit(tx, actor, unitOf(before), { inspectionDueOn: due }, now);
  }
  await tx.update(maintenanceRecord).set(set).where(eq(maintenanceRecord.id, id));
  await resolveDefects(tx, actor, id, now);
  const record = (await findMaintenance(tx, id)) as MaintenanceRecordView;
  event(tx, actor, "completed", id, changePayload(MAINTENANCE_KIND, was, record, names));
  return record;
}

// Cancel an open or in-progress job, with a reason. Its unit goes back in
// service if this record took it out.
export async function cancelMaintenance(
  tx: Tx,
  actor: SignedIn,
  id: string,
  reason: string,
  now = new Date(),
): Promise<MaintenanceRecordView | undefined> {
  await lockFleet(tx);
  const before = await lockRecord(tx, id);
  if (!before) return undefined;
  const was = (await findMaintenance(tx, id)) as MaintenanceRecordView;
  if (before.status === "cancelled") return was;
  if (before.status === "completed")
    throw maintenanceState("A completed record is reopened before it is cancelled");
  await releaseOutOfService(tx, actor, before, now);
  await tx
    .update(maintenanceRecord)
    .set({
      cancelledAt: now,
      cancelledBy: actor.principalId,
      cancelReason: reason,
      outOfServiceSetAt: null,
      updatedAt: now,
    })
    .where(eq(maintenanceRecord.id, id));
  await releaseDefects(tx, actor, id, now);
  const record = (await findMaintenance(tx, id)) as MaintenanceRecordView;
  const names = [
    "status",
    "cancelled",
    ...(before.outOfServiceSetAt ? ["outOfService"] : []),
    ...(was.defectIds.length ? ["defectIds"] : []),
  ];
  event(tx, actor, "cancelled", id, changePayload(MAINTENANCE_KIND, was, record, names));
  return record;
}

// Take a completed or cancelled job back to open (in progress when it had
// started). An inspection date it moved stays where it is.
export async function reopenMaintenance(
  tx: Tx,
  actor: SignedIn,
  id: string,
  now = new Date(),
): Promise<MaintenanceRecordView | undefined> {
  await lockFleet(tx);
  const before = await lockRecord(tx, id);
  if (!before) return undefined;
  const was = (await findMaintenance(tx, id)) as MaintenanceRecordView;
  if (before.status === "open" || before.status === "in_progress") return was;
  // Clearing the completion must not move the day its readings count from.
  const kept = await readDays(tx, before);
  await tx
    .update(maintenanceRecord)
    .set({
      odometerReadOn: before.odometer === null ? null : kept.odometer,
      engineHoursReadOn: before.engineHours === null ? null : kept.engineHours,
      completedOn: null,
      completedBy: null,
      cancelledAt: null,
      cancelledBy: null,
      cancelReason: null,
      updatedAt: now,
    })
    .where(eq(maintenanceRecord.id, id));
  if (before.status === "completed") await unresolveDefects(tx, actor, id, now);
  const record = (await findMaintenance(tx, id)) as MaintenanceRecordView;
  event(
    tx,
    actor,
    "reopened",
    id,
    changePayload(MAINTENANCE_KIND, was, record, ["status", "completed", "cancelled"]),
  );
  return record;
}

// Delete a record entered by mistake (MA7): refused while expenses or
// documents name it; cancel it instead. Its unit goes back in service if it
// took it out.
export async function deleteMaintenance(
  tx: Tx,
  actor: SignedIn,
  id: string,
  now = new Date(),
): Promise<MaintenanceRow | undefined> {
  await lockFleet(tx);
  const before = await lockRecord(tx, id);
  if (!before) return undefined;
  const [cost] = await tx
    .select({ id: expense.id })
    .from(expense)
    .where(eq(expense.maintenanceId, id))
    .limit(1);
  const [doc] = await tx
    .select({ id: documentLink.id })
    .from(documentLink)
    .where(eq(documentLink.maintenanceId, id))
    .limit(1);
  if (cost || doc) {
    throw maintenanceInUse("Expenses or documents name this record; cancel it instead");
  }
  await releaseOutOfService(tx, actor, before, now);
  await tx.delete(maintenanceRecord).where(eq(maintenanceRecord.id, id));
  event(tx, actor, "deleted", id, {
    truckId: before.truckId,
    trailerId: before.trailerId,
    category: before.category,
  });
  return before;
}

// ---- reads ----

async function decorate(db: Pick<Tx, "select">, rows: MaintenanceRow[]): Promise<MaintenanceRecordView[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const links = await db
    .select({ maintenanceId: documentLink.maintenanceId, documentId: documentLink.documentId })
    .from(documentLink)
    .where(inArray(documentLink.maintenanceId, ids))
    .orderBy(asc(documentLink.documentId));
  const costs = await db
    .select({
      id: expense.id,
      maintenanceId: expense.maintenanceId,
      status: expense.status,
      amount: expense.amount,
      approvedAmount: expense.approvedAmount,
    })
    .from(expense)
    .where(and(inArray(expense.maintenanceId, ids), ne(expense.status, "voided")))
    .orderBy(asc(expense.id));
  const defects = await db
    .select({ id: maintenanceDefect.id, maintenanceId: maintenanceDefect.maintenanceId })
    .from(maintenanceDefect)
    .where(inArray(maintenanceDefect.maintenanceId, ids))
    .orderBy(asc(maintenanceDefect.id));
  const truckIds = rows.flatMap((r) => (r.truckId ? [r.truckId] : []));
  const trailerIds = rows.flatMap((r) => (r.trailerId ? [r.trailerId] : []));
  const units = new Map<string, string>();
  if (truckIds.length) {
    for (const t of await db
      .select({ id: truck.id, unitNumber: truck.unitNumber })
      .from(truck)
      .where(inArray(truck.id, truckIds)))
      units.set(t.id, t.unitNumber);
  }
  if (trailerIds.length) {
    for (const t of await db
      .select({ id: trailer.id, unitNumber: trailer.unitNumber })
      .from(trailer)
      .where(inArray(trailer.id, trailerIds)))
      units.set(t.id, t.unitNumber);
  }
  return rows.map((r) => {
    const mine = costs.filter((c) => c.maintenanceId === r.id);
    const approved = mine
      .filter((c) => c.status === "approved")
      .reduce((n, c) => n + cents(c.approvedAmount ?? "0"), 0);
    const submitted = mine.filter((c) => c.status === "submitted").reduce((n, c) => n + cents(c.amount), 0);
    return {
      ...r,
      unitNumber: units.get((r.truckId ?? r.trailerId) as string) ?? "",
      documentIds: links.filter((l) => l.maintenanceId === r.id).map((l) => l.documentId),
      defectIds: defects.filter((d) => d.maintenanceId === r.id).map((d) => d.id),
      costs: { approved: approved / 100, submitted: submitted / 100, expenseIds: mine.map((c) => c.id) },
    };
  });
}

export async function findMaintenance(
  db: Pick<Tx, "select">,
  id: string,
): Promise<MaintenanceRecordView | undefined> {
  const rows = await db.select().from(maintenanceRecord).where(eq(maintenanceRecord.id, id));
  return (await decorate(db, rows))[0];
}

export type MaintenanceQuery = Paging & {
  after?: string | undefined;
  status?: MaintenanceStatus | undefined;
  category?: MaintenanceCategory | undefined;
  truckId?: string | undefined;
  trailerId?: string | undefined;
  serviceId?: string | undefined;
  // Completed on or after / before.
  from?: string | undefined;
  to?: string | undefined;
  open?: boolean | undefined;
};

// Oldest first, by id.
export async function listMaintenance(
  db: Pick<Tx, "select">,
  q: MaintenanceQuery,
): Promise<Listed<MaintenanceRecordView>> {
  const filters = and(
    q.status ? eq(maintenanceRecord.status, q.status) : undefined,
    q.open === true ? inArray(maintenanceRecord.status, ["open", "in_progress"]) : undefined,
    q.category ? eq(maintenanceRecord.category, q.category) : undefined,
    q.truckId ? eq(maintenanceRecord.truckId, q.truckId) : undefined,
    q.trailerId ? eq(maintenanceRecord.trailerId, q.trailerId) : undefined,
    q.serviceId ? eq(maintenanceRecord.serviceId, q.serviceId) : undefined,
    q.from ? gte(maintenanceRecord.completedOn, q.from) : undefined,
    q.to ? lte(maintenanceRecord.completedOn, q.to) : undefined,
  );
  const rows = await db
    .select()
    .from(maintenanceRecord)
    .where(and(filters, q.after ? gt(maintenanceRecord.id, q.after) : undefined))
    .orderBy(asc(maintenanceRecord.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await decorate(db, rows), total: await countOf(db, q, maintenanceRecord, filters) };
}

// The record an expense names, for the expense store: exists, and its unit.
export async function maintenanceUnitOf(db: Pick<Tx, "select">, id: string): Promise<Unit | undefined> {
  const [row] = await db
    .select({ truckId: maintenanceRecord.truckId, trailerId: maintenanceRecord.trailerId })
    .from(maintenanceRecord)
    .where(eq(maintenanceRecord.id, id));
  return row ? unitOf(row) : undefined;
}
