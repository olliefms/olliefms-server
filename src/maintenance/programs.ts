import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type MaintenanceCategory,
  type MaintenanceUnitKind,
  maintenanceAssignment,
  maintenanceProgram,
  maintenanceService,
  type ServiceIntervals,
  trailer,
  truck,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { fleetToday } from "../fleet/common.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { maintenanceUnit, nameTaken, Problem } from "../http/problems.js";

// Maintenance programs (decision MA5): a named list of services, each due
// every so many miles, engine hours or days, assigned to many trucks or many
// trailers. Editing a service changes it for every unit at once; a unit may
// override one service's intervals. docs/STATE_MACHINES.md section 39.

export const PROGRAM_KIND = "maintenance_program" as const;

export type ProgramRow = typeof maintenanceProgram.$inferSelect;
export type ServiceRow = typeof maintenanceService.$inferSelect;
export type AssignmentRow = typeof maintenanceAssignment.$inferSelect;

export type ProgramUnit = {
  unitId: string;
  unitNumber: string;
  startedOn: string;
  startOdometer: number | null;
  startEngineHours: number | null;
  overrides: Record<string, ServiceIntervals>;
};

export type ProgramRecord = ProgramRow & { services: ServiceRow[]; units: ProgramUnit[] };

export type ServiceInput = {
  id?: string | undefined;
  name: string;
  category: MaintenanceCategory;
  everyMiles?: number | null | undefined;
  everyEngineHours?: number | null | undefined;
  everyDays?: number | null | undefined;
};

export type ProgramInput = {
  name: string;
  appliesTo: MaintenanceUnitKind;
  notes?: string | null | undefined;
  services: ServiceInput[];
};

export type ProgramPatch = {
  name?: string | undefined;
  notes?: string | null | undefined;
  archived?: boolean | undefined;
  // The whole list, in order: a service with an id is that service, changed;
  // one without is new; one left out is removed (records that named it keep
  // their history, without the link).
  services?: ServiceInput[] | undefined;
};

export type UnitInput = {
  unitId: string;
  startedOn?: string | undefined;
  startOdometer?: number | null | undefined;
  startEngineHours?: number | null | undefined;
  overrides?: Record<string, ServiceIntervals> | undefined;
};

export const MAX_SERVICES = 50;

const badInput = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path, message }],
  });
const unavailable = (path: string, detail: string) =>
  new Problem(422, "link-unavailable", "Unprocessable Content", detail, {
    errors: [{ path, message: detail }],
  });

const programEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated",
  id: string,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, { type: `${PROGRAM_KIND}.${type}`, entityKind: PROGRAM_KIND, entityId: id, actor, payload });

const hoursText = (v: number | null | undefined) =>
  v === undefined ? undefined : v === null ? null : v.toFixed(1);

function checkIntervals(
  path: string,
  i: {
    everyMiles?: number | null | undefined;
    everyEngineHours?: number | null | undefined;
    everyDays?: number | null | undefined;
  },
) {
  if (i.everyMiles == null && i.everyEngineHours == null && i.everyDays == null) {
    throw badInput(path, "a service is due by miles, engine hours or days: give at least one");
  }
}

function checkServices(list: ServiceInput[]) {
  if (list.length > MAX_SERVICES) throw badInput("services", `at most ${MAX_SERVICES} services`);
  const names = new Set<string>();
  list.forEach((s, i) => {
    checkIntervals(`services.${i}`, s);
    const key = s.name.toLowerCase();
    if (names.has(key)) throw badInput(`services.${i}.name`, "two services have this name");
    names.add(key);
  });
}

async function guardName<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code === UNIQUE_VIOLATION && constraint === "maintenance_program_name_active") {
      throw nameTaken("Another active program has this name");
    }
    throw err;
  }
}

async function lockProgram(tx: Tx, id: string) {
  const [row] = await tx.select().from(maintenanceProgram).where(eq(maintenanceProgram.id, id)).for("update");
  return row;
}

const serviceValues = (s: ServiceInput, position: number) => ({
  name: s.name,
  category: s.category,
  everyMiles: s.everyMiles ?? null,
  everyEngineHours: s.everyEngineHours ?? null,
  everyDays: s.everyDays ?? null,
  position,
});

export async function createProgram(
  tx: Tx,
  actor: SignedIn,
  input: ProgramInput,
  now = new Date(),
): Promise<ProgramRecord> {
  checkServices(input.services);
  const [row] = await guardName(
    tx
      .insert(maintenanceProgram)
      .values({
        name: input.name,
        appliesTo: input.appliesTo,
        notes: input.notes ?? null,
        createdBy: actor.principalId,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: maintenanceProgram.id }),
  );
  if (!row) throw new Error("createProgram: insert returned no row");
  if (input.services.length) {
    await tx
      .insert(maintenanceService)
      .values(input.services.map((s, i) => ({ ...serviceValues(s, i), programId: row.id })));
  }
  programEvent(tx, actor, "created", row.id, { name: input.name, appliesTo: input.appliesTo });
  return (await findProgram(tx, row.id)) as ProgramRecord;
}

export async function updateProgram(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: ProgramPatch,
  now = new Date(),
): Promise<ProgramRecord | undefined> {
  const before = await lockProgram(tx, id);
  if (!before) return undefined;
  const was = (await findProgram(tx, id)) as ProgramRecord;
  const set: Record<string, unknown> = {};
  const names: string[] = [];
  if (patch.name !== undefined && patch.name !== before.name) {
    set.name = patch.name;
    names.push("name");
  }
  if (patch.notes !== undefined && patch.notes !== before.notes) {
    set.notes = patch.notes;
    names.push("notes");
  }
  if (patch.archived !== undefined && patch.archived !== (before.archivedAt !== null)) {
    set.archivedAt = patch.archived ? now : null;
    names.push("archived");
  }
  if (patch.services !== undefined) {
    checkServices(patch.services);
    const current = new Map(was.services.map((s) => [s.id, s]));
    for (const [i, s] of patch.services.entries()) {
      if (s.id !== undefined && !current.has(s.id)) {
        throw unavailable(`services.${i}.id`, "No service with this id in the program");
      }
    }
    const kept = new Set(patch.services.flatMap((s) => (s.id ? [s.id] : [])));
    const gone = was.services.filter((s) => !kept.has(s.id)).map((s) => s.id);
    // Names are unique within a program: clear the old names first, so two
    // services may swap theirs.
    if (gone.length) await tx.delete(maintenanceService).where(inArray(maintenanceService.id, gone));
    for (const s of patch.services) {
      if (s.id) {
        await tx
          .update(maintenanceService)
          .set({ name: `~renaming~${s.id}` })
          .where(eq(maintenanceService.id, s.id));
      }
    }
    for (const [i, s] of patch.services.entries()) {
      if (s.id) {
        await tx.update(maintenanceService).set(serviceValues(s, i)).where(eq(maintenanceService.id, s.id));
      } else {
        await tx.insert(maintenanceService).values({ ...serviceValues(s, i), programId: id });
      }
    }
    // A removed service's overrides go with it.
    if (gone.length) {
      const units = await tx
        .select({ id: maintenanceAssignment.id, overrides: maintenanceAssignment.overrides })
        .from(maintenanceAssignment)
        .where(eq(maintenanceAssignment.programId, id));
      for (const u of units) {
        const left = Object.fromEntries(Object.entries(u.overrides).filter(([k]) => !gone.includes(k)));
        if (Object.keys(left).length !== Object.keys(u.overrides).length) {
          await tx
            .update(maintenanceAssignment)
            .set({ overrides: left })
            .where(eq(maintenanceAssignment.id, u.id));
        }
      }
    }
  }
  if (names.length || patch.services !== undefined) set.updatedAt = now;
  if (Object.keys(set).length) {
    await guardName(tx.update(maintenanceProgram).set(set).where(eq(maintenanceProgram.id, id)));
  }
  const record = (await findProgram(tx, id)) as ProgramRecord;
  const servicesChanged =
    patch.services !== undefined && JSON.stringify(serviceView(was)) !== JSON.stringify(serviceView(record));
  if (servicesChanged) names.push("services");
  if (!names.length) return record;
  programEvent(tx, actor, "updated", id, changePayload(PROGRAM_KIND, was, record, names));
  return record;
}

const serviceView = (r: ProgramRecord) =>
  r.services.map((s) => [s.id, s.name, s.category, s.everyMiles, s.everyEngineHours, s.everyDays]);

// The unit rows named, of the program's kind, active.
async function unitsOf(tx: Tx, kind: MaintenanceUnitKind, ids: string[]) {
  const t = kind === "truck" ? truck : trailer;
  return tx.select({ id: t.id, archivedAt: t.archivedAt }).from(t).where(inArray(t.id, ids));
}

function checkOverrides(program: ProgramRecord, path: string, overrides: Record<string, ServiceIntervals>) {
  for (const [serviceId, o] of Object.entries(overrides)) {
    const s = program.services.find((x) => x.id === serviceId);
    if (!s) throw unavailable(path, `No service ${serviceId} in the program`);
    checkIntervals(`${path}.${serviceId}`, {
      everyMiles: o.everyMiles === undefined ? s.everyMiles : o.everyMiles,
      everyEngineHours: o.everyEngineHours === undefined ? s.everyEngineHours : o.everyEngineHours,
      everyDays: o.everyDays === undefined ? s.everyDays : o.everyDays,
    });
  }
}

// Put trucks or trailers in the program. A unit starts from the day and
// readings given (today and none, when left out).
export async function addProgramUnits(
  tx: Tx,
  actor: SignedIn,
  id: string,
  units: UnitInput[],
  now = new Date(),
): Promise<ProgramRecord | undefined> {
  const before = await lockProgram(tx, id);
  if (!before) return undefined;
  if (before.archivedAt) throw maintenanceUnit("The program is archived; restore it first");
  const was = (await findProgram(tx, id)) as ProgramRecord;
  const ids = units.map((u) => u.unitId);
  if (new Set(ids).size !== ids.length) throw badInput("units", "a unit is named twice");
  const found = new Map((await unitsOf(tx, before.appliesTo, ids)).map((u) => [u.id, u]));
  const today = await fleetToday(tx, now);
  for (const [i, u] of units.entries()) {
    const row = found.get(u.unitId);
    if (!row) throw unavailable(`units.${i}.unitId`, `No ${before.appliesTo} ${u.unitId}`);
    if (row.archivedAt) throw unavailable(`units.${i}.unitId`, `The ${before.appliesTo} is archived`);
    if (was.units.some((x) => x.unitId === u.unitId)) {
      throw maintenanceUnit(`The ${before.appliesTo} ${u.unitId} is already in the program`);
    }
    if (u.startedOn && u.startedOn > today) throw badInput(`units.${i}.startedOn`, "not in the future");
    if (u.overrides) checkOverrides(was, `units.${i}.overrides`, u.overrides);
  }
  if (units.length) {
    await tx.insert(maintenanceAssignment).values(
      units.map((u) => ({
        programId: id,
        truckId: before.appliesTo === "truck" ? u.unitId : null,
        trailerId: before.appliesTo === "trailer" ? u.unitId : null,
        startedOn: u.startedOn ?? today,
        startOdometer: u.startOdometer ?? null,
        startEngineHours: hoursText(u.startEngineHours) ?? null,
        overrides: u.overrides ?? {},
      })),
    );
  }
  await tx.update(maintenanceProgram).set({ updatedAt: now }).where(eq(maintenanceProgram.id, id));
  const record = (await findProgram(tx, id)) as ProgramRecord;
  programEvent(tx, actor, "updated", id, {
    ...changePayload(PROGRAM_KIND, was, record, ["units"]),
    added: ids,
  });
  return record;
}

// Change one unit's start or overrides in the program.
export async function updateProgramUnit(
  tx: Tx,
  actor: SignedIn,
  id: string,
  unitId: string,
  patch: Omit<UnitInput, "unitId">,
  now = new Date(),
): Promise<ProgramRecord | undefined> {
  const before = await lockProgram(tx, id);
  if (!before) return undefined;
  const was = (await findProgram(tx, id)) as ProgramRecord;
  const unit = was.units.find((u) => u.unitId === unitId);
  if (!unit) return undefined;
  const today = await fleetToday(tx, now);
  if (patch.startedOn && patch.startedOn > today) throw badInput("startedOn", "not in the future");
  if (patch.overrides) checkOverrides(was, "overrides", patch.overrides);
  const set: Record<string, unknown> = {};
  if (patch.startedOn !== undefined) set.startedOn = patch.startedOn;
  if (patch.startOdometer !== undefined) set.startOdometer = patch.startOdometer;
  if (patch.startEngineHours !== undefined) set.startEngineHours = hoursText(patch.startEngineHours);
  if (patch.overrides !== undefined) set.overrides = patch.overrides;
  if (!Object.keys(set).length) return was;
  await tx
    .update(maintenanceAssignment)
    .set(set)
    .where(
      and(
        eq(maintenanceAssignment.programId, id),
        before.appliesTo === "truck"
          ? eq(maintenanceAssignment.truckId, unitId)
          : eq(maintenanceAssignment.trailerId, unitId),
      ),
    );
  await tx.update(maintenanceProgram).set({ updatedAt: now }).where(eq(maintenanceProgram.id, id));
  const record = (await findProgram(tx, id)) as ProgramRecord;
  programEvent(tx, actor, "updated", id, {
    ...changePayload(PROGRAM_KIND, was, record, ["units"]),
    changedUnit: unitId,
  });
  return record;
}

// Take a unit out of the program. Its records stay, with their service.
export async function removeProgramUnit(
  tx: Tx,
  actor: SignedIn,
  id: string,
  unitId: string,
  now = new Date(),
): Promise<ProgramRecord | undefined> {
  const before = await lockProgram(tx, id);
  if (!before) return undefined;
  const was = (await findProgram(tx, id)) as ProgramRecord;
  if (!was.units.some((u) => u.unitId === unitId)) return undefined;
  await tx
    .delete(maintenanceAssignment)
    .where(
      and(
        eq(maintenanceAssignment.programId, id),
        before.appliesTo === "truck"
          ? eq(maintenanceAssignment.truckId, unitId)
          : eq(maintenanceAssignment.trailerId, unitId),
      ),
    );
  await tx.update(maintenanceProgram).set({ updatedAt: now }).where(eq(maintenanceProgram.id, id));
  const record = (await findProgram(tx, id)) as ProgramRecord;
  programEvent(tx, actor, "updated", id, {
    ...changePayload(PROGRAM_KIND, was, record, ["units"]),
    removed: [unitId],
  });
  return record;
}

// ---- reads ----

async function decorate(db: Pick<Tx, "select">, rows: ProgramRow[]): Promise<ProgramRecord[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const services = await db
    .select()
    .from(maintenanceService)
    .where(inArray(maintenanceService.programId, ids))
    .orderBy(asc(maintenanceService.position));
  const assignments = await db
    .select({
      programId: maintenanceAssignment.programId,
      truckId: maintenanceAssignment.truckId,
      trailerId: maintenanceAssignment.trailerId,
      startedOn: maintenanceAssignment.startedOn,
      startOdometer: maintenanceAssignment.startOdometer,
      startEngineHours: maintenanceAssignment.startEngineHours,
      overrides: maintenanceAssignment.overrides,
      unitNumber: sql<string>`coalesce(${truck.unitNumber}, ${trailer.unitNumber})`,
    })
    .from(maintenanceAssignment)
    .leftJoin(truck, eq(truck.id, maintenanceAssignment.truckId))
    .leftJoin(trailer, eq(trailer.id, maintenanceAssignment.trailerId))
    .where(inArray(maintenanceAssignment.programId, ids))
    .orderBy(sql`coalesce(${truck.unitNumber}, ${trailer.unitNumber})`, asc(maintenanceAssignment.id));
  return rows.map((r) => ({
    ...r,
    services: services.filter((s) => s.programId === r.id),
    units: assignments
      .filter((a) => a.programId === r.id)
      .map((a) => ({
        unitId: (a.truckId ?? a.trailerId) as string,
        unitNumber: a.unitNumber,
        startedOn: a.startedOn,
        startOdometer: a.startOdometer,
        startEngineHours: a.startEngineHours === null ? null : Number(a.startEngineHours),
        overrides: a.overrides,
      })),
  }));
}

export async function findProgram(db: Pick<Tx, "select">, id: string): Promise<ProgramRecord | undefined> {
  const rows = await db.select().from(maintenanceProgram).where(eq(maintenanceProgram.id, id));
  return (await decorate(db, rows))[0];
}

export async function listPrograms(
  db: Pick<Tx, "select">,
  q: Paging & {
    after?: string | undefined;
    archived: "false" | "true" | "any";
    appliesTo?: MaintenanceUnitKind | undefined;
  },
): Promise<Listed<ProgramRecord>> {
  const filters = and(
    q.archived === "false" ? isNull(maintenanceProgram.archivedAt) : undefined,
    q.archived === "true" ? isNotNull(maintenanceProgram.archivedAt) : undefined,
    q.appliesTo ? eq(maintenanceProgram.appliesTo, q.appliesTo) : undefined,
  );
  const rows = await db
    .select()
    .from(maintenanceProgram)
    .where(and(filters, q.after ? gt(maintenanceProgram.id, q.after) : undefined))
    .orderBy(asc(maintenanceProgram.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await decorate(db, rows), total: await countOf(db, q, maintenanceProgram, filters) };
}
