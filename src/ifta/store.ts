import { and, asc, between, eq, gt, gte, inArray, isNull, lt, lte, ne, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import {
  complianceRecord,
  driver,
  type IftaCoverage,
  iftaCrossing,
  iftaGpsDay,
  iftaGpsMiles,
  iftaProfile,
  iftaTripSheet,
  iftaTripSheetLine,
  position,
  truck,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { iftaState, notFound, Problem } from "../http/problems.js";
import { type DayMiles, type Fix, milesByDay } from "./distance.js";
import { isIftaMember, knownJurisdiction, US_STATES } from "./jurisdictions.js";

// Every write to IFTA's tables (decisions IF1-IF7, docs/STATE_MACHINES.md
// section 45): the profile, GPS days (written only by the ifta.distance job
// through rewriteDays), and trip sheets.

export const IFTA_PROFILE_KIND = "ifta_profile" as const;
export const IFTA_SHEET_KIND = "ifta_trip_sheet" as const;

// Serialises the ifta.distance job's rewrites of a tenant's GPS days across
// instances.
export const IFTA_DISTANCE_LOCK = 0x6f6c6c6966;

export const badInput = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path, message }],
  });
const unavailable = (path: string, detail: string) =>
  new Problem(422, "link-unavailable", "Unprocessable Content", detail, {
    errors: [{ path, message: detail }],
  });

const num = (v: string | null) => (v === null ? null : Number(v));
const tenth = (v: number) => (Math.round(v * 10) / 10).toFixed(1);
const hundredth = (v: number) => (Math.round(v * 100) / 100).toFixed(2);

// ---- quarters ----

export type Quarter = { year: number; quarter: 1 | 2 | 3 | 4 };

export const quarterOf = (day: string): Quarter => ({
  year: Number(day.slice(0, 4)),
  quarter: (Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1) as 1 | 2 | 3 | 4,
});

export function quarterDays(q: Quarter): { from: string; to: string } {
  const startMonth = (q.quarter - 1) * 3 + 1;
  const end = new Date(Date.UTC(q.year, startMonth + 2, 0));
  return {
    from: `${q.year}-${String(startMonth).padStart(2, "0")}-01`,
    to: end.toISOString().slice(0, 10),
  };
}

// The return is due the last day of the month after the quarter.
export function quarterDue(q: Quarter): string {
  const end = new Date(Date.UTC(q.year, q.quarter * 3 + 1, 0));
  return end.toISOString().slice(0, 10);
}

export const quarterName = (q: Quarter) => `${q.year}-Q${q.quarter}`;

export function parseQuarter(s: string): Quarter | null {
  const m = /^(20\d{2})-Q([1-4])$/.exec(s);
  return m ? { year: Number(m[1]), quarter: Number(m[2]) as 1 | 2 | 3 | 4 } : null;
}

// ---- the profile (IF1) ----

export type ProfileRow = typeof iftaProfile.$inferSelect;
export type ProfileView = ProfileRow & { licenseNumber: string | null; licenseExpiresOn: string | null };

export async function findProfile(tx: Pick<Tx, "select">): Promise<ProfileView | undefined> {
  const [row] = await tx
    .select({
      profile: iftaProfile,
      licenseNumber: complianceRecord.number,
      licenseExpiresOn: complianceRecord.expiresOn,
    })
    .from(iftaProfile)
    .leftJoin(complianceRecord, eq(complianceRecord.id, iftaProfile.licenseRecordId));
  return row
    ? { ...row.profile, licenseNumber: row.licenseNumber, licenseExpiresOn: row.licenseExpiresOn }
    : undefined;
}

export type ProfileInput = {
  baseJurisdiction: string;
  licenseRecordId?: string | null | undefined;
  notes?: string | null | undefined;
};

export async function putProfile(tx: Tx, actor: SignedIn, input: ProfileInput, now = new Date()) {
  const base = input.baseJurisdiction.toUpperCase();
  if (!US_STATES.has(base) || !isIftaMember(base)) {
    throw badInput("baseJurisdiction", "must be a US state in IFTA (Canadian base jurisdictions come later)");
  }
  if (input.licenseRecordId) {
    const [rec] = await tx
      .select({
        type: complianceRecord.type,
        archivedAt: complianceRecord.archivedAt,
        carrierId: complianceRecord.carrierId,
      })
      .from(complianceRecord)
      .where(eq(complianceRecord.id, input.licenseRecordId))
      .for("share");
    if (rec?.type !== "ifta_license") {
      throw unavailable("licenseRecordId", "No IFTA licence compliance record has this id");
    }
    if (rec.archivedAt) throw unavailable("licenseRecordId", "The IFTA licence record is archived");
    if (rec.carrierId) {
      throw unavailable("licenseRecordId", "That licence is a carrier's; the return is filed under your own");
    }
  }
  // One row per tenant: the unique index serialises two first writes.
  const [before] = await tx.select().from(iftaProfile).for("update");
  const values = {
    baseJurisdiction: base,
    licenseRecordId: input.licenseRecordId ?? null,
    notes: input.notes ?? null,
    updatedBy: actor.principalId,
    updatedAt: now,
  };
  let id: string;
  if (before) {
    await tx.update(iftaProfile).set(values).where(eq(iftaProfile.id, before.id));
    id = before.id;
  } else {
    const [row] = await tx
      .insert(iftaProfile)
      .values({ ...values, createdBy: actor.principalId, createdAt: now })
      .onConflictDoNothing()
      .returning({ id: iftaProfile.id });
    if (!row) throw iftaState("The IFTA profile was created at the same moment; try again");
    id = row.id;
  }
  writeEvent(tx, {
    type: `${IFTA_PROFILE_KIND}.${before ? "updated" : "created"}`,
    entityKind: IFTA_PROFILE_KIND,
    entityId: id,
    actor,
    payload: before
      ? changePayload(
          IFTA_PROFILE_KIND,
          before,
          { ...before, ...values },
          (["baseJurisdiction", "licenseRecordId", "notes"] as const).filter((k) => before[k] !== values[k]),
        )
      : { baseJurisdiction: base, licenseRecordId: values.licenseRecordId },
  });
  return (await findProfile(tx)) as ProfileView;
}

// ---- GPS days (IF4, IF5), written by the ifta.distance job ----

const DAY_MS = 86_400_000;
const LOOKBACK_MS = 14 * DAY_MS;

const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

export function daysFrom(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

async function fixesOf(tx: Tx, truckId: string, from: Date, to: Date) {
  const rows = await tx
    .select({
      at: position.recordedAt,
      lat: position.lat,
      lng: position.lng,
      odometer: position.odometerMiles,
    })
    .from(position)
    .where(and(eq(position.truckId, truckId), gte(position.recordedAt, from), lt(position.recordedAt, to)))
    .orderBy(asc(position.recordedAt), asc(position.id));
  return rows.map((r): Fix => ({ at: r.at, lat: r.lat, lng: r.lng, odometer: num(r.odometer) }));
}

async function fixBefore(tx: Tx, truckId: string, at: Date): Promise<Fix | undefined> {
  const [r] = await tx
    .select({
      at: position.recordedAt,
      lat: position.lat,
      lng: position.lng,
      odometer: position.odometerMiles,
    })
    .from(position)
    .where(
      and(
        eq(position.truckId, truckId),
        lt(position.recordedAt, at),
        gte(position.recordedAt, new Date(at.getTime() - LOOKBACK_MS)),
      ),
    )
    .orderBy(sql`${position.recordedAt} desc`, sql`${position.id} desc`)
    .limit(1);
  return r ? { at: r.at, lat: r.lat, lng: r.lng, odometer: num(r.odometer) } : undefined;
}

// Works out and rewrites a truck's GPS days, from..to (local dates in zone).
// Repeatable: each day is replaced whole. A day is never replaced by one
// worked out from fewer fixes: its positions were pruned (past the IFTA keep
// window, or while the truck was not reported), and the stored day is the
// only record left.
export async function rewriteDays(tx: Tx, zone: string, truckId: string, from: string, to: string) {
  await lockForTenant(tx, IFTA_DISTANCE_LOCK);
  // Wide enough in UTC to hold every local day asked, whatever the zone.
  const start = new Date(Date.parse(`${from}T00:00:00Z`) - 2 * DAY_MS);
  const end = new Date(Date.parse(`${to}T00:00:00Z`) + 2 * DAY_MS);
  const before = await fixBefore(tx, truckId, start);
  const fixes = await fixesOf(tx, truckId, start, end);
  const stored = new Map(
    (
      await tx
        .select({ day: iftaGpsDay.day, fixes: iftaGpsDay.fixes })
        .from(iftaGpsDay)
        .where(and(eq(iftaGpsDay.truckId, truckId), between(iftaGpsDay.day, from, to)))
    ).map((r) => [r.day, r.fixes]),
  );
  const days = milesByDay(fixes, zone, new Set(daysFrom(from, to)), before).filter(
    (d) => d.fixes >= (stored.get(d.day) ?? 0),
  );
  const replaced = days.map((d) => d.day).filter((day) => stored.has(day));
  if (replaced.length) {
    await tx
      .delete(iftaGpsDay)
      .where(and(eq(iftaGpsDay.truckId, truckId), inArray(iftaGpsDay.day, replaced)));
    await tx
      .delete(iftaGpsMiles)
      .where(and(eq(iftaGpsMiles.truckId, truckId), inArray(iftaGpsMiles.day, replaced)));
    await tx
      .delete(iftaCrossing)
      .where(and(eq(iftaCrossing.truckId, truckId), inArray(iftaCrossing.day, replaced)));
  }
  const kept = days.filter((d) => d.fixes > 0 || d.miles > 0);
  if (!kept.length) return 0;
  await tx.insert(iftaGpsDay).values(kept.map((d) => dayRow(truckId, d)));
  const miles = kept.flatMap((d) =>
    [...d.byJurisdiction].map(([jurisdiction, m]) => ({
      truckId,
      day: d.day,
      jurisdiction,
      miles: hundredth(m.miles),
      estimatedMiles: hundredth(m.estimatedMiles),
    })),
  );
  if (miles.length) await tx.insert(iftaGpsMiles).values(miles);
  const crossings = kept.flatMap((d) =>
    d.crossings.map((c) => ({
      truckId,
      day: d.day,
      at: c.at,
      fromJurisdiction: c.from,
      toJurisdiction: c.to,
      lat: Math.round(c.lat * 1e5) / 1e5,
      lng: Math.round(c.lng * 1e5) / 1e5,
      odometer: c.odometer === null ? null : tenth(c.odometer),
      estimated: c.estimated,
    })),
  );
  if (crossings.length) await tx.insert(iftaCrossing).values(crossings);
  return kept.length;
}

const dayRow = (truckId: string, d: DayMiles) => ({
  truckId,
  day: d.day,
  fixes: d.fixes,
  gaps: d.gaps,
  jumps: d.jumps,
  miles: tenth(d.miles),
  estimatedMiles: tenth(d.estimatedMiles),
  odometerMiles: tenth(d.odometerMiles),
  firstFixAt: d.firstFixAt,
  lastFixAt: d.lastFixAt,
  odometerStart: d.odometerStart === null ? null : tenth(d.odometerStart),
  odometerEnd: d.odometerEnd === null ? null : tenth(d.odometerEnd),
});

// The first fix after `at` (within the lookback), if any: a late fix before
// it changes the stretch that ends on it.
export async function fixAfter(tx: Pick<Tx, "select">, truckId: string, at: Date): Promise<Date | undefined> {
  const [r] = await tx
    .select({ at: position.recordedAt })
    .from(position)
    .where(
      and(
        eq(position.truckId, truckId),
        gt(position.recordedAt, at),
        lt(position.recordedAt, new Date(at.getTime() + LOOKBACK_MS)),
      ),
    )
    .orderBy(asc(position.recordedAt))
    .limit(1);
  return r?.at;
}

// The trucks whose positions arrived since `since`, with the span of times
// those positions were taken at.
export async function touchedTrucks(tx: Pick<Tx, "select">, since: Date) {
  return tx
    .select({
      truckId: position.truckId,
      first: sql<Date>`min(${position.recordedAt})`.mapWith((v) => new Date(v)),
      last: sql<Date>`max(${position.recordedAt})`.mapWith((v) => new Date(v)),
    })
    .from(position)
    .where(and(gte(position.receivedAt, since), sql`${position.truckId} is not null`))
    .groupBy(position.truckId);
}

// Trucks with positions or GPS days in a range: the ones a recompute rewrites.
export async function trucksInRange(
  tx: Pick<Tx, "selectDistinct">,
  from: Date,
  to: Date,
  fromDay: string,
  toDay: string,
) {
  const a = await tx
    .selectDistinct({ id: position.truckId })
    .from(position)
    .where(
      and(sql`${position.truckId} is not null`, gte(position.recordedAt, from), lt(position.recordedAt, to)),
    );
  const b = await tx
    .selectDistinct({ id: iftaGpsDay.truckId })
    .from(iftaGpsDay)
    .where(between(iftaGpsDay.day, fromDay, toDay));
  return [...new Set([...a, ...b].map((r) => r.id as string))];
}

// ---- trip sheets (IF6, IF7) ----

export type SheetLine = {
  jurisdiction: string;
  miles: number;
  exemptMiles: number;
  exemptReason: string | null;
};
export type SheetRow = typeof iftaTripSheet.$inferSelect;
export type SheetView = SheetRow & {
  unitNumber: string;
  lines: SheetLine[];
  miles: number;
  exemptMiles: number;
};

export type SheetFields = {
  driverId?: string | null | undefined;
  startOn?: string | undefined;
  endOn?: string | undefined;
  origin?: string | null | undefined;
  destination?: string | null | undefined;
  route?: string | null | undefined;
  odometerStart?: number | null | undefined;
  odometerEnd?: number | null | undefined;
  notes?: string | null | undefined;
  lines?: SheetLine[] | undefined;
  archived?: boolean | undefined;
};
export type SheetInput = SheetFields & {
  truckId: string;
  startOn: string;
  endOn: string;
  lines: SheetLine[];
};

async function linesOf(tx: Pick<Tx, "select">, ids: string[]) {
  if (!ids.length) return new Map<string, SheetLine[]>();
  const rows = await tx
    .select()
    .from(iftaTripSheetLine)
    .where(inArray(iftaTripSheetLine.sheetId, ids))
    .orderBy(asc(iftaTripSheetLine.position));
  const out = new Map<string, SheetLine[]>();
  for (const r of rows) {
    const list = out.get(r.sheetId) ?? [];
    list.push({
      jurisdiction: r.jurisdiction,
      miles: Number(r.miles),
      exemptMiles: Number(r.exemptMiles),
      exemptReason: r.exemptReason,
    });
    out.set(r.sheetId, list);
  }
  return out;
}

const viewOfSheet = (row: SheetRow, unitNumber: string, lines: SheetLine[]): SheetView => ({
  ...row,
  unitNumber,
  lines,
  miles: Math.round(lines.reduce((s, l) => s + l.miles, 0) * 10) / 10,
  exemptMiles: Math.round(lines.reduce((s, l) => s + l.exemptMiles, 0) * 10) / 10,
});

export async function findSheet(tx: Pick<Tx, "select">, id: string): Promise<SheetView | undefined> {
  const [row] = await tx
    .select({ sheet: iftaTripSheet, unitNumber: truck.unitNumber })
    .from(iftaTripSheet)
    .innerJoin(truck, eq(truck.id, iftaTripSheet.truckId))
    .where(eq(iftaTripSheet.id, id));
  if (!row) return undefined;
  return viewOfSheet(row.sheet, row.unitNumber, (await linesOf(tx, [id])).get(id) ?? []);
}

export type SheetQuery = Paging & {
  after?: string | undefined;
  truckId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  archived?: boolean | undefined;
};

export async function listSheets(tx: Pick<Tx, "select">, q: SheetQuery): Promise<Listed<SheetView>> {
  const filters = and(
    q.truckId ? eq(iftaTripSheet.truckId, q.truckId) : undefined,
    q.from ? gte(iftaTripSheet.endOn, q.from) : undefined,
    q.to ? lte(iftaTripSheet.startOn, q.to) : undefined,
    q.archived === true
      ? sql`${iftaTripSheet.archivedAt} is not null`
      : q.archived === false
        ? isNull(iftaTripSheet.archivedAt)
        : undefined,
  );
  const rows = await tx
    .select({ sheet: iftaTripSheet, unitNumber: truck.unitNumber })
    .from(iftaTripSheet)
    .innerJoin(truck, eq(truck.id, iftaTripSheet.truckId))
    .where(and(filters, q.after ? sql`${iftaTripSheet.id} > ${q.after}` : undefined))
    .orderBy(asc(iftaTripSheet.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  const lines = await linesOf(
    tx,
    rows.map((r) => r.sheet.id),
  );
  return {
    rows: rows.map((r) => viewOfSheet(r.sheet, r.unitNumber, lines.get(r.sheet.id) ?? [])),
    total: await countOf(tx, q, iftaTripSheet, filters),
  };
}

function checkLines(lines: SheetLine[]) {
  if (!lines.length) throw badInput("lines", "name at least one jurisdiction");
  const seen = new Set<string>();
  for (const [i, l] of lines.entries()) {
    const code = l.jurisdiction.toUpperCase();
    if (!knownJurisdiction(code))
      throw badInput(`lines.${i}.jurisdiction`, `${code} is not a state or province`);
    if (seen.has(code)) throw badInput(`lines.${i}.jurisdiction`, "each jurisdiction once");
    seen.add(code);
    if (l.exemptMiles > l.miles) throw badInput(`lines.${i}.exemptMiles`, "at most the line's miles");
    if (l.exemptMiles > 0 && !l.exemptReason) {
      throw badInput(`lines.${i}.exemptReason`, "say why the miles are not taxed");
    }
  }
}

function checkDates(startOn: string, endOn: string) {
  if (startOn > endOn) throw badInput("endOn", "must be on or after startOn");
  const a = quarterOf(startOn);
  const b = quarterOf(endOn);
  if (a.year !== b.year || a.quarter !== b.quarter) {
    throw badInput("endOn", "a trip sheet lies in one quarter; split it at the quarter's end");
  }
}

function checkOdometers(start: number | null | undefined, end: number | null | undefined) {
  if (start != null && end != null && end < start)
    throw badInput("odometerEnd", "must be at least odometerStart");
}

// A live sheet of the truck whose days overlap these: two would claim the
// same day. Under the truck's row lock, so two writes cannot both pass.
async function checkOverlap(tx: Tx, truckId: string, startOn: string, endOn: string, except?: string) {
  const [other] = await tx
    .select({ id: iftaTripSheet.id })
    .from(iftaTripSheet)
    .where(
      and(
        eq(iftaTripSheet.truckId, truckId),
        isNull(iftaTripSheet.archivedAt),
        lte(iftaTripSheet.startOn, endOn),
        gte(iftaTripSheet.endOn, startOn),
        except ? ne(iftaTripSheet.id, except) : undefined,
      ),
    )
    .limit(1);
  if (other) throw iftaState(`Trip sheet ${other.id} already covers some of these days for this truck`);
}

async function lockTruck(tx: Tx, truckId: string) {
  const [row] = await tx
    .select({ archivedAt: truck.archivedAt })
    .from(truck)
    .where(eq(truck.id, truckId))
    .for("no key update");
  if (!row) throw unavailable("truckId", `No truck ${truckId}`);
  return row;
}

async function checkDriver(tx: Tx, driverId: string) {
  const [row] = await tx.select({ id: driver.id }).from(driver).where(eq(driver.id, driverId)).for("share");
  if (!row) throw unavailable("driverId", `No driver ${driverId}`);
}

async function setLines(tx: Tx, sheetId: string, lines: SheetLine[]) {
  await tx.delete(iftaTripSheetLine).where(eq(iftaTripSheetLine.sheetId, sheetId));
  await tx.insert(iftaTripSheetLine).values(
    lines.map((l, i) => ({
      sheetId,
      jurisdiction: l.jurisdiction.toUpperCase(),
      miles: tenth(l.miles),
      exemptMiles: tenth(l.exemptMiles),
      exemptReason: l.exemptMiles > 0 ? l.exemptReason : null,
      position: i + 1,
    })),
  );
}

const sheetEvent = (tx: Tx, actor: SignedIn, type: "created" | "updated", id: string, payload: object) =>
  writeEvent(tx, {
    type: `${IFTA_SHEET_KIND}.${type}`,
    entityKind: IFTA_SHEET_KIND,
    entityId: id,
    actor,
    payload: payload as Record<string, unknown>,
  });

export async function createSheet(tx: Tx, actor: SignedIn, input: SheetInput, now = new Date()) {
  checkDates(input.startOn, input.endOn);
  checkOdometers(input.odometerStart, input.odometerEnd);
  checkLines(input.lines);
  const t = await lockTruck(tx, input.truckId);
  if (t.archivedAt) throw unavailable("truckId", "The truck is archived; restore it first");
  if (input.driverId) await checkDriver(tx, input.driverId);
  if (!input.archived) await checkOverlap(tx, input.truckId, input.startOn, input.endOn);
  const [row] = await tx
    .insert(iftaTripSheet)
    .values({
      truckId: input.truckId,
      driverId: input.driverId ?? null,
      startOn: input.startOn,
      endOn: input.endOn,
      origin: input.origin ?? null,
      destination: input.destination ?? null,
      route: input.route ?? null,
      odometerStart: input.odometerStart == null ? null : tenth(input.odometerStart),
      odometerEnd: input.odometerEnd == null ? null : tenth(input.odometerEnd),
      notes: input.notes ?? null,
      archivedAt: input.archived ? now : null,
      createdBy: actor.principalId,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: iftaTripSheet.id });
  if (!row) throw new Error("createSheet: insert returned no row");
  await setLines(tx, row.id, input.lines);
  const view = (await findSheet(tx, row.id)) as SheetView;
  sheetEvent(tx, actor, "created", row.id, {
    truckId: input.truckId,
    startOn: input.startOn,
    endOn: input.endOn,
    miles: view.miles,
  });
  return view;
}

export async function updateSheet(tx: Tx, actor: SignedIn, id: string, patch: SheetFields, now = new Date()) {
  const [found] = await tx
    .select({ truckId: iftaTripSheet.truckId })
    .from(iftaTripSheet)
    .where(eq(iftaTripSheet.id, id));
  if (!found) return undefined;
  await lockTruck(tx, found.truckId);
  const [before] = await tx.select().from(iftaTripSheet).where(eq(iftaTripSheet.id, id)).for("update");
  if (!before) return undefined;
  const beforeView = (await findSheet(tx, id)) as SheetView;
  const startOn = patch.startOn ?? before.startOn;
  const endOn = patch.endOn ?? before.endOn;
  checkDates(startOn, endOn);
  const odoStart = patch.odometerStart !== undefined ? patch.odometerStart : num(before.odometerStart);
  const odoEnd = patch.odometerEnd !== undefined ? patch.odometerEnd : num(before.odometerEnd);
  checkOdometers(odoStart, odoEnd);
  if (patch.lines) checkLines(patch.lines);
  if (patch.driverId) await checkDriver(tx, patch.driverId);
  const archived = patch.archived ?? before.archivedAt !== null;
  if (!archived) await checkOverlap(tx, before.truckId, startOn, endOn, id);
  const set: Partial<typeof iftaTripSheet.$inferInsert> = {};
  if (patch.driverId !== undefined) set.driverId = patch.driverId;
  if (patch.startOn !== undefined) set.startOn = patch.startOn;
  if (patch.endOn !== undefined) set.endOn = patch.endOn;
  if (patch.origin !== undefined) set.origin = patch.origin;
  if (patch.destination !== undefined) set.destination = patch.destination;
  if (patch.route !== undefined) set.route = patch.route;
  if (patch.odometerStart !== undefined) set.odometerStart = odoStart === null ? null : tenth(odoStart);
  if (patch.odometerEnd !== undefined) set.odometerEnd = odoEnd === null ? null : tenth(odoEnd);
  if (patch.notes !== undefined) set.notes = patch.notes;
  if (patch.archived !== undefined && patch.archived !== (before.archivedAt !== null)) {
    set.archivedAt = patch.archived ? now : null;
  }
  const linesChanged =
    patch.lines !== undefined &&
    JSON.stringify(normalLines(patch.lines)) !== JSON.stringify(beforeView.lines);
  if (!Object.keys(set).length && !linesChanged) return beforeView;
  set.updatedAt = now;
  await tx.update(iftaTripSheet).set(set).where(eq(iftaTripSheet.id, id));
  if (linesChanged) await setLines(tx, id, patch.lines as SheetLine[]);
  const after = (await findSheet(tx, id)) as SheetView;
  const changed = [
    ...Object.keys(set)
      .filter((k) => k !== "updatedAt")
      .map((k) => (k === "archivedAt" ? "archived" : k)),
    ...(linesChanged ? ["lines"] : []),
  ];
  sheetEvent(tx, actor, "updated", id, changePayload(IFTA_SHEET_KIND, beforeView, after, changed));
  return after;
}

const normalLines = (lines: SheetLine[]) =>
  lines.map((l) => ({
    jurisdiction: l.jurisdiction.toUpperCase(),
    miles: Number(tenth(l.miles)),
    exemptMiles: Number(tenth(l.exemptMiles)),
    exemptReason: l.exemptMiles > 0 ? l.exemptReason : null,
  }));

// ---- what the truck drove (IF6): GPS days, with trip sheets over them ----

export type JurisdictionMiles = {
  truckId: string;
  unitNumber: string;
  jurisdiction: string;
  miles: number;
  exemptMiles: number;
  taxableMiles: number;
  estimatedMiles: number;
  gpsMiles: number;
  tripSheetMiles: number;
  member: boolean;
  // The truck's ifta_coverage now: only "own" trucks' miles go on the
  // fleet's return.
  coverage: IftaCoverage;
};

// GPS rows on no day a live trip sheet covers: the sheet replaces those days
// (IF6), their miles and what was wrong with their track alike.
export const notOnSheet = (gps: typeof iftaGpsMiles | typeof iftaGpsDay) =>
  sql`not exists (select 1 from ${iftaTripSheet} s where s.truck_id = ${gps.truckId}
    and s.archived_at is null and ${gps.day} between s.start_on and s.end_on)`;

// Miles per truck and jurisdiction from..to. A GPS day counts unless a live
// trip sheet of the truck covers it; a live trip sheet counts in the range
// that holds its endOn (a sheet never spans quarters).
export async function distanceFor(
  tx: Pick<Tx, "select">,
  from: string,
  to: string,
  truckIds?: string[],
): Promise<JurisdictionMiles[]> {
  if (truckIds && !truckIds.length) return [];
  const gps = await tx
    .select({
      truckId: iftaGpsMiles.truckId,
      jurisdiction: iftaGpsMiles.jurisdiction,
      miles: sql<string>`sum(${iftaGpsMiles.miles})`,
      estimated: sql<string>`sum(${iftaGpsMiles.estimatedMiles})`,
    })
    .from(iftaGpsMiles)
    .where(
      and(
        between(iftaGpsMiles.day, from, to),
        notOnSheet(iftaGpsMiles),
        truckIds ? inArray(iftaGpsMiles.truckId, truckIds) : undefined,
      ),
    )
    .groupBy(iftaGpsMiles.truckId, iftaGpsMiles.jurisdiction);
  const sheets = await tx
    .select({
      truckId: iftaTripSheet.truckId,
      jurisdiction: iftaTripSheetLine.jurisdiction,
      miles: sql<string>`sum(${iftaTripSheetLine.miles})`,
      exempt: sql<string>`sum(${iftaTripSheetLine.exemptMiles})`,
    })
    .from(iftaTripSheetLine)
    .innerJoin(iftaTripSheet, eq(iftaTripSheet.id, iftaTripSheetLine.sheetId))
    .where(
      and(
        isNull(iftaTripSheet.archivedAt),
        between(iftaTripSheet.endOn, from, to),
        truckIds ? inArray(iftaTripSheet.truckId, truckIds) : undefined,
      ),
    )
    .groupBy(iftaTripSheet.truckId, iftaTripSheetLine.jurisdiction);
  const out = new Map<string, JurisdictionMiles>();
  const row = (truckId: string, jurisdiction: string) => {
    const key = `${truckId}:${jurisdiction}`;
    let r = out.get(key);
    if (!r) {
      r = {
        truckId,
        unitNumber: truckId,
        jurisdiction,
        miles: 0,
        exemptMiles: 0,
        taxableMiles: 0,
        estimatedMiles: 0,
        gpsMiles: 0,
        tripSheetMiles: 0,
        member: isIftaMember(jurisdiction),
        coverage: "own",
      };
      out.set(key, r);
    }
    return r;
  };
  for (const g of gps) {
    const r = row(g.truckId, g.jurisdiction);
    r.gpsMiles += Number(g.miles);
    r.estimatedMiles += Number(g.estimated);
  }
  for (const s of sheets) {
    const r = row(s.truckId, s.jurisdiction);
    r.tripSheetMiles += Number(s.miles);
    r.exemptMiles += Number(s.exempt);
  }
  const round = (v: number) => Math.round(v * 10) / 10;
  const ids = [...new Set([...out.values()].map((r) => r.truckId))];
  const trucks = new Map(
    ids.length
      ? (
          await tx
            .select({ id: truck.id, unitNumber: truck.unitNumber, coverage: truck.iftaCoverage })
            .from(truck)
            .where(inArray(truck.id, ids))
        ).map((t) => [t.id, t])
      : [],
  );
  return [...out.values()]
    .map((r) => {
      const miles = r.gpsMiles + r.tripSheetMiles;
      const t = trucks.get(r.truckId);
      return {
        ...r,
        unitNumber: t?.unitNumber ?? r.truckId,
        coverage: (t?.coverage as IftaCoverage | undefined) ?? "own",
        miles: round(miles),
        exemptMiles: round(r.exemptMiles),
        taxableMiles: round(miles - r.exemptMiles),
        estimatedMiles: round(r.estimatedMiles),
        gpsMiles: round(r.gpsMiles),
        tripSheetMiles: round(r.tripSheetMiles),
      };
    })
    .sort((a, b) =>
      a.truckId === b.truckId ? (a.jurisdiction < b.jurisdiction ? -1 : 1) : a.truckId < b.truckId ? -1 : 1,
    );
}

export type TruckDay = {
  day: string;
  source: "gps" | "trip_sheet";
  tripSheetId: string | null;
  fixes: number;
  gaps: number;
  jumps: number;
  miles: number;
  estimatedMiles: number;
  odometerMiles: number;
  odometerStart: number | null;
  odometerEnd: number | null;
  firstFixAt: Date | null;
  lastFixAt: Date | null;
  jurisdictions: Array<{ jurisdiction: string; miles: number; estimatedMiles: number }>;
  crossings: Array<{
    at: Date;
    from: string;
    to: string;
    lat: number;
    lng: number;
    odometer: number | null;
    estimated: boolean;
  }>;
};

// A truck's GPS days from..to, each saying whether a trip sheet replaces it.
export async function truckDays(tx: Pick<Tx, "select">, truckId: string, from: string, to: string) {
  const days = await tx
    .select()
    .from(iftaGpsDay)
    .where(and(eq(iftaGpsDay.truckId, truckId), between(iftaGpsDay.day, from, to)))
    .orderBy(asc(iftaGpsDay.day));
  const miles = await tx
    .select()
    .from(iftaGpsMiles)
    .where(and(eq(iftaGpsMiles.truckId, truckId), between(iftaGpsMiles.day, from, to)))
    .orderBy(asc(iftaGpsMiles.jurisdiction));
  const crossings = await tx
    .select()
    .from(iftaCrossing)
    .where(and(eq(iftaCrossing.truckId, truckId), between(iftaCrossing.day, from, to)))
    .orderBy(asc(iftaCrossing.at));
  const sheets = await tx
    .select({ id: iftaTripSheet.id, startOn: iftaTripSheet.startOn, endOn: iftaTripSheet.endOn })
    .from(iftaTripSheet)
    .where(
      and(
        eq(iftaTripSheet.truckId, truckId),
        isNull(iftaTripSheet.archivedAt),
        lte(iftaTripSheet.startOn, to),
        gte(iftaTripSheet.endOn, from),
      ),
    );
  const sheetOf = (day: string) => sheets.find((s) => s.startOn <= day && day <= s.endOn)?.id ?? null;
  return days.map((d): TruckDay => {
    const sheet = sheetOf(d.day);
    return {
      day: d.day,
      source: sheet ? "trip_sheet" : "gps",
      tripSheetId: sheet,
      fixes: d.fixes,
      gaps: d.gaps,
      jumps: d.jumps,
      miles: Number(d.miles),
      estimatedMiles: Number(d.estimatedMiles),
      odometerMiles: Number(d.odometerMiles),
      odometerStart: num(d.odometerStart),
      odometerEnd: num(d.odometerEnd),
      firstFixAt: d.firstFixAt,
      lastFixAt: d.lastFixAt,
      jurisdictions: miles
        .filter((m) => m.day === d.day)
        .map((m) => ({
          jurisdiction: m.jurisdiction,
          miles: Number(m.miles),
          estimatedMiles: Number(m.estimatedMiles),
        })),
      crossings: crossings
        .filter((c) => c.day === d.day)
        .map((c) => ({
          at: c.at,
          from: c.fromJurisdiction,
          to: c.toJurisdiction,
          lat: c.lat,
          lng: c.lng,
          odometer: num(c.odometer),
          estimated: c.estimated,
        })),
    };
  });
}

export const noSuchSheet = () => notFound("Trip sheet not found");
