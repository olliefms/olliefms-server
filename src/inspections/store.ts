import { and, asc, desc, eq, gte, inArray, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import { rosterAt } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type AnsweredItem,
  driver,
  type InspectionKind,
  type ItemResult,
  inspectionDefect,
  inspectionReport,
  inspectionReview,
  inspectionUnit,
  maintenanceDefect,
  maintenanceDefectAck,
  maintenanceRecord,
  principal,
  type ReviewedDefect,
  trailer,
  trailerHitch,
  truck,
  truckSeat,
} from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { fleetZone, lockFleet } from "../fleet/common.js";
import { dayEnd, dayStart } from "../fleet/days.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { Problem } from "../http/problems.js";
import { limitRecent } from "../http/recentLimit.js";
import { byInstant, type Place, sortedBy, sorting } from "../http/sorting.js";
import {
  acknowledged,
  attachToDefect,
  type DefectRecord,
  type DefectWriter,
  findDefects,
  holdForDefect,
  markUnsafe,
  type OwnEquipment,
  recordDefect,
} from "../maintenance/defects.js";
import type { Unit } from "../maintenance/store.js";
import { raiseNotification } from "../notifications/raise.js";
import { itemsNow } from "./checklist.js";
import { type InspectionItem, REPORT_STATEMENTS, REVIEW_STATEMENT } from "./items.js";

// Driver vehicle inspection reports (docs/STATE_MACHINES.md section 56,
// docs/design/inspection-reports.md). A driver signs one report for the truck
// and the trailers behind it. What is wrong is a maintenance_defect like any
// other, so repairing or closing it (src/maintenance/) is the carrier's
// certification on the report, and nothing here copies it. A report is
// written once and never changed; the next driver's review is a row of its
// own. Reports come late (an app without signal), so everything here goes by
// when the driver signed, not by when it arrived.

export const INSPECTION_KIND = "inspection_report" as const;
export const REPORTS_PER_HOUR = 30;
const DAY_MS = 86_400_000;
// How far ahead of ours a phone's clock may be.
const CLOCK_SKEW_MS = 5 * 60_000;
export const MAX_AGE_DAYS = 30;

export type NewDefect = {
  itemKey: string;
  description: string;
  unsafe?: boolean | undefined;
  documentIds?: string[] | undefined;
};
export type KnownDefect = {
  defectId: string;
  itemKey?: string | undefined;
  note?: string | null | undefined;
  unsafe?: boolean | undefined;
  documentIds?: string[] | undefined;
};
export type Sheet = {
  items: Array<{ key: string; result: Exclude<ItemResult, "not_answered"> }>;
  defects?: Array<NewDefect | KnownDefect> | undefined;
};
export type ReportInput = {
  submissionId: string;
  kind: InspectionKind;
  truckId: string;
  startedAt?: Date | undefined;
  inspectedAt: Date;
  odometer?: number | null | undefined;
  notes?: string | null | undefined;
  signedName: string;
  driverId?: string | undefined;
  truck?: Sheet | undefined;
  trailers?: Array<Sheet & { trailerId: string }> | undefined;
};

type UnitRow = typeof inspectionUnit.$inferSelect;
type ReviewRow = typeof inspectionReview.$inferSelect;
export type ListedDefect = typeof inspectionDefect.$inferSelect & {
  defect: DefectRecord;
  // Who certified it as repaired or as needing no repair, and where.
  certifiedByName: string | null;
  vendor: string | null;
};
export type UnitRecord = UnitRow & {
  defects: ListedDefect[];
  reviews: ReviewRow[];
  // It is the last report that lists defects on this unit, and no driver has
  // signed for them since the last was certified. awaiting() says the same in SQL.
  awaitsReview: boolean;
};
export type ReportRecord = typeof inspectionReport.$inferSelect & {
  truckUnitNumber: string;
  // The driver profile's name, beside the one they typed.
  driverName: string;
  units: UnitRecord[];
};

const badInput = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path, message }],
  });
const unavailable = (path: string, detail: string) =>
  new Problem(422, "link-unavailable", "Unprocessable Content", detail, {
    errors: [{ path, message: detail }],
  });

const event = (tx: Tx, actor: SignedIn, type: string, id: string, payload: Record<string, unknown>) =>
  writeEvent(tx, {
    type: `${INSPECTION_KIND}.${type}`,
    entityKind: INSPECTION_KIND,
    entityId: id,
    actor,
    payload,
  });

// ---- who and what, at the time ----

// When something the app recorded late still counts: a trailer hooked, or a
// seat taken, without signal reaches the server after the inspection did.
const RECORDED_LATE_MS = 2 * DAY_MS;
type Window = { from: Date; to: Date };
const reportWindow = (at: Date): Window => ({
  from: new Date(at.getTime() - DAY_MS),
  to: new Date(at.getTime() + RECORDED_LATE_MS),
});
const reviewWindow = (at: Date): Window => ({ from: at, to: new Date(at.getTime() + RECORDED_LATE_MS) });

const seatedIn = (w: Window) =>
  and(lte(truckSeat.seatedAt, w.to), or(isNull(truckSeat.unseatedAt), gte(truckSeat.unseatedAt, w.from)));

// The trucks a caller was in during the window: a device's own, or those a
// driver was seated in.
async function trucksIn(db: Pick<Tx, "select">, p: SignedIn, w: Window): Promise<string[]> {
  if (p.kind === "device") return [p.truckId];
  if (!p.driverProfileId) return [];
  const rows = await db
    .select({ id: truckSeat.truckId })
    .from(truckSeat)
    .where(and(eq(truckSeat.driverId, p.driverProfileId), seatedIn(w)));
  return rows.map((r) => r.id);
}

// The trailers behind those trucks during the window, for a driver while they
// were in the truck: what the next driver hooks is not theirs.
async function trailersIn(
  db: Pick<Tx, "select">,
  p: SignedIn,
  truckIds: string[],
  w: Window,
): Promise<string[]> {
  if (!truckIds.length) return [];
  const together =
    p.kind === "device"
      ? undefined
      : sql`exists (select 1 from ${truckSeat}
          where ${truckSeat}.truck_id = ${trailerHitch}.truck_id
            and ${truckSeat}.driver_id = ${p.driverProfileId ?? null}
            and ${seatedIn(w)}
            and (${truckSeat}.unseated_at is null or ${truckSeat}.unseated_at >= ${trailerHitch}.hooked_at)
            and (${trailerHitch}.dropped_at is null or ${trailerHitch}.dropped_at >= ${truckSeat}.seated_at))`;
  const rows = await db
    .select({ id: trailerHitch.trailerId })
    .from(trailerHitch)
    .where(
      and(
        inArray(trailerHitch.truckId, truckIds),
        lte(trailerHitch.hookedAt, w.to),
        or(isNull(trailerHitch.droppedAt), gte(trailerHitch.droppedAt, w.from)),
        together,
      ),
    );
  return rows.map((r) => r.id);
}

// The driver whose signature this is. A person signs for themselves; on a
// truck's tablet, which nobody signs in to, the app names one of its drivers.
async function signerOf(
  db: Pick<Tx, "select">,
  p: SignedIn,
  driverId: string | undefined,
  window: Window,
): Promise<{ driverId: string; signedBy: string; viaTablet: boolean }> {
  if (p.kind !== "device") {
    if (!p.driverProfileId) {
      throw new Problem(
        409,
        "not-a-driver",
        "Conflict",
        "Only a driver signs an inspection; your sign-in has no driver profile",
      );
    }
    if (driverId !== undefined && driverId !== p.driverProfileId) {
      throw unavailable("driverId", "You can sign only for yourself");
    }
    return { driverId: p.driverProfileId, signedBy: p.principalId, viaTablet: false };
  }
  if (driverId === undefined) throw badInput("driverId", "a truck's tablet says which driver signed");
  const [seat] = await db
    .select({ id: truckSeat.id })
    .from(truckSeat)
    .where(and(eq(truckSeat.driverId, driverId), eq(truckSeat.truckId, p.truckId), seatedIn(window)))
    .limit(1);
  if (!seat) throw unavailable("driverId", "Not a driver of this truck");
  return { driverId, signedBy: p.principalId, viaTablet: true };
}

// A time the driver's device gave: not from the future, a slightly fast clock
// aside, nor too old to be anything but a wrong clock.
function checkedTime(path: string, at: Date, now: Date): Date {
  if (at.getTime() > now.getTime() + CLOCK_SKEW_MS) throw badInput(path, "is in the future");
  if (at.getTime() < now.getTime() - MAX_AGE_DAYS * DAY_MS) {
    throw badInput(path, `is more than ${MAX_AGE_DAYS} days ago`);
  }
  return at > now ? now : at;
}

// ---- a report ----

type CheckedSheet = {
  unit: Unit;
  path: string;
  items: AnsweredItem[];
  known: Map<string, InspectionItem>;
  defects: Array<NewDefect | KnownDefect>;
};

function checkSheet(
  unit: Unit,
  path: string,
  sheet: Sheet,
  active: InspectionItem[],
  retired: InspectionItem[],
): CheckedSheet {
  const known = new Map([...retired, ...active].map((i) => [i.key, i]));
  const given = new Map<string, ItemResult>();
  sheet.items.forEach((i, at) => {
    if (!known.has(i.key)) throw badInput(`${path}.items.${at}.key`, "is not an item on the inspection");
    if (given.has(i.key)) throw badInput(`${path}.items.${at}.key`, "is answered twice");
    given.set(i.key, i.result);
  });
  const missing = active.filter((i) => i.required && !given.has(i.key));
  if (missing.length) {
    throw badInput(`${path}.items`, `answer ${missing.map((i) => i.key).join(", ")} too`);
  }
  const defects = sheet.defects ?? [];
  const explained = new Set<string>();
  const named = new Set<string>();
  defects.forEach((d, at) => {
    if (d.itemKey !== undefined) {
      if (given.get(d.itemKey) !== "defect") {
        throw badInput(`${path}.defects.${at}.itemKey`, "must be an item answered as a defect");
      }
      explained.add(d.itemKey);
    }
    if ("defectId" in d) {
      if (named.has(d.defectId)) throw badInput(`${path}.defects.${at}.defectId`, "is there twice");
      named.add(d.defectId);
    }
  });
  const bare = [...given].filter(([key, result]) => result === "defect" && !explained.has(key));
  if (bare.length) {
    throw badInput(`${path}.defects`, `say what is wrong with ${bare.map(([key]) => key).join(", ")}`);
  }
  return {
    unit,
    path,
    known,
    defects,
    // What is on the list now, then what was on it when the driver answered.
    items: [...active, ...retired.filter((i) => given.has(i.key))].map((i) => ({
      key: i.key,
      label: i.label,
      required: i.required,
      result: given.get(i.key) ?? "not_answered",
    })),
  };
}

// The defect as it stands now: one that came back after its repair goes on
// under a record of its own, so an app that still names the first means that.
async function latestRepeat(tx: Tx, named: typeof maintenanceDefect.$inferSelect) {
  let last = named;
  while (last.resolvedAt) {
    const [next] = await tx
      .select()
      .from(maintenanceDefect)
      .where(eq(maintenanceDefect.repeatOfId, last.id))
      .orderBy(desc(maintenanceDefect.id))
      .limit(1)
      .for("update");
    if (!next) break;
    last = next;
  }
  return last;
}

const findSubmission = async (tx: Tx, actor: SignedIn, submissionId: string) => {
  const [row] = await tx
    .select({ id: inspectionReport.id })
    .from(inspectionReport)
    .where(
      and(eq(inspectionReport.signedBy, actor.principalId), eq(inspectionReport.submissionId, submissionId)),
    );
  return row ? ((await findReport(tx, row.id)) as ReportRecord) : undefined;
};

// Saves a signed report. Sent again, it is answered as it was saved.
export async function submitReport(
  tx: Tx,
  w: DefectWriter,
  input: ReportInput,
  now = new Date(),
): Promise<{ report: ReportRecord; created: boolean }> {
  const { actor } = w;
  const before = await findSubmission(tx, actor, input.submissionId);
  if (before) return { report: before, created: false };
  await limitRecent(tx, {
    key: `inspection:${actor.principalId}`,
    what: "inspection reports from one sign-in",
    max: REPORTS_PER_HOUR,
    seconds: 3600,
    made: sql`select created_at as at from ${inspectionReport} where signed_by = ${actor.principalId}`,
  });
  await lockFleet(tx);
  // The same report sent twice at once waited for the lock.
  const raced = await findSubmission(tx, actor, input.submissionId);
  if (raced) return { report: raced, created: false };

  const inspectedAt = checkedTime("inspectedAt", input.inspectedAt, now);
  // A clock set right in between: when it began is not known, and the report stands.
  const startedAt = input.startedAt && input.startedAt <= inspectedAt ? input.startedAt : null;
  // What the driver had around signing: a trailer dropped before the
  // end-of-day report counts, and so does one hooked while the app had no
  // signal and so recorded after the inspection of it.
  const window = reportWindow(inspectedAt);
  const signer = await signerOf(tx, actor, input.driverId, window);
  if (!(await trucksIn(tx, actor, window)).includes(input.truckId)) {
    throw unavailable("truckId", "Not a truck you were in");
  }
  const trailers = input.trailers ?? [];
  if (!input.truck && !trailers.length)
    throw badInput("truck", "a report covers the truck, a trailer or both");
  const hooked = await trailersIn(tx, actor, [input.truckId], window);
  const list = await itemsNow(tx);
  const sheets: CheckedSheet[] = [];
  if (input.truck) {
    const unit: Unit = { kind: "truck", id: input.truckId };
    sheets.push(checkSheet(unit, "truck", input.truck, list.active.truck, list.retired.truck));
  }
  trailers.forEach((t, at) => {
    if (!hooked.includes(t.trailerId)) {
      throw unavailable(`trailers.${at}.trailerId`, "Not a trailer hooked to that truck");
    }
    if (sheets.some((s) => s.unit.id === t.trailerId)) {
      throw badInput(`trailers.${at}.trailerId`, "is there twice");
    }
    const unit: Unit = { kind: "trailer", id: t.trailerId };
    sheets.push(checkSheet(unit, `trailers.${at}`, t, list.active.trailer, list.retired.trailer));
  });

  const driverIds = [...new Set([signer.driverId, ...(await rosterAt(tx, input.truckId, inspectedAt))])];
  const [report] = await tx
    .insert(inspectionReport)
    .values({
      submissionId: input.submissionId,
      kind: input.kind,
      truckId: input.truckId,
      startedAt,
      inspectedAt,
      odometer: input.odometer ?? null,
      notes: input.notes ?? null,
      ...signer,
      signedName: input.signedName,
      statement: REPORT_STATEMENTS[input.kind],
      driverIds,
      createdAt: now,
    })
    .returning({ id: inspectionReport.id });
  if (!report) throw new Error("submitReport: insert returned no row");

  // What the office has not heard of yet.
  const news: Array<{ unit: string; description: string; unsafe: boolean }> = [];
  for (const [position, s] of sheets.entries()) {
    const t = s.unit.kind === "truck" ? truck : trailer;
    const [u] = await tx
      .select({ unitNumber: t.unitNumber, plate: t.plate, plateState: t.plateState })
      .from(t)
      .where(eq(t.id, s.unit.id));
    if (!u) throw new Error("submitReport: the unit is gone");
    const [row] = await tx
      .insert(inspectionUnit)
      .values({
        reportId: report.id,
        truckId: s.unit.kind === "truck" ? s.unit.id : null,
        trailerId: s.unit.kind === "trailer" ? s.unit.id : null,
        position,
        ...u,
        items: s.items,
      })
      .returning({ id: inspectionUnit.id });
    if (!row) throw new Error("submitReport: insert returned no unit");
    const label = `${s.unit.kind === "truck" ? "Truck" : "Trailer"} ${u.unitNumber}`;
    for (const [at, d] of s.defects.entries()) {
      const item = d.itemKey === undefined ? undefined : s.known.get(d.itemKey);
      const common = {
        odometer: s.unit.kind === "truck" ? (input.odometer ?? null) : null,
        documentIds: d.documentIds ?? [],
        driverIds,
        reportedAt: inspectedAt,
        inspectionId: report.id,
      };
      let defectId: string;
      let unsafe = d.unsafe === true;
      let seenAgain = false;
      if (!("defectId" in d)) {
        const made = await recordDefect(
          tx,
          w,
          s.unit,
          { ...common, category: item?.category ?? "other", description: d.description, unsafe },
          now,
        );
        defectId = made.id;
        news.push({ unit: label, description: d.description, unsafe });
      } else {
        const [named] = await tx
          .select()
          .from(maintenanceDefect)
          .where(eq(maintenanceDefect.id, d.defectId))
          .for("update");
        if (!named || (named.truckId ?? named.trailerId) !== s.unit.id) {
          throw unavailable(`${s.path}.defects.${at}.defectId`, `No defect ${d.defectId} on this unit`);
        }
        const old = await latestRepeat(tx, named);
        seenAgain = true;
        if (old.resolvedAt && old.resolvedAt <= inspectedAt) {
          // Certified as dealt with before this inspection, and still there.
          const description = d.note ?? `Still there: ${old.description}`.slice(0, 2000);
          const made = await recordDefect(
            tx,
            w,
            s.unit,
            { ...common, category: old.category, description, unsafe, repeatOfId: old.id },
            now,
          );
          defectId = made.id;
          news.push({ unit: label, description, unsafe });
        } else {
          defectId = old.id;
          unsafe ||= old.unsafe;
          await attachToDefect(tx, w, old.id, d.documentIds ?? [], true);
          // Dealt with since the driver signed: nothing is left to act on.
          // Unsafe by this driver's word, the unit goes out, also one put back
          // in service with the defect open.
          if (d.unsafe === true && !old.resolvedAt) {
            const held = old.unsafe
              ? await holdForDefect(tx, actor, old, now)
              : await markUnsafe(tx, actor, old, report.id, now);
            if (held || !old.unsafe) news.push({ unit: label, description: old.description, unsafe });
          }
        }
      }
      await tx
        .insert(inspectionDefect)
        .values({
          unitId: row.id,
          defectId,
          position: at,
          itemKey: item?.key ?? null,
          itemLabel: item?.label ?? null,
          unsafe,
          seenAgain,
          note: ("note" in d && d.note) || null,
        })
        // A defect and the one that repeats it, both named: listed once.
        .onConflictDoUpdate({
          target: [inspectionDefect.unitId, inspectionDefect.defectId],
          set: { unsafe: sql`${inspectionDefect.unsafe} or excluded.unsafe` },
        });
    }
  }

  const saved = (await findReport(tx, report.id)) as ReportRecord;
  const subject = saved.units
    .map((u) => `${u.truckId ? "Truck" : "Trailer"} ${u.unitNumber}`)
    .join(", ")
    .slice(0, 200);
  event(tx, actor, "submitted", report.id, {
    kind: input.kind,
    truckId: input.truckId,
    trailerIds: trailers.map((t) => t.trailerId),
    driverId: signer.driverId,
    inspectedAt: inspectedAt.toISOString(),
    defectIds: saved.units.flatMap((u) => u.defects.map((d) => d.defectId)),
  });
  if (news.length) {
    const first = news.find((n) => n.unsafe) ?? (news[0] as (typeof news)[number]);
    raiseNotification(tx, {
      type: "maintenance.inspection_defects",
      entity: { kind: INSPECTION_KIND, id: report.id },
      data: {
        inspectionId: report.id,
        kind: input.kind,
        subject,
        defects: news.length,
        unsafe: news.some((n) => n.unsafe),
        unsafeUnits: [...new Set(news.filter((n) => n.unsafe).map((n) => n.unit))].join(", ").slice(0, 200),
        first: `${first.unit}: ${first.description}`.slice(0, 200),
        inspectedAt: inspectedAt.toISOString(),
      },
      target: { kind: "holders" },
      key: `maintenance.inspection_defects:${report.id}`,
    });
  }
  return { report: saved, created: true };
}

// ---- the next driver's review ----

export type ReviewInput = {
  signedName: string;
  driverId?: string | undefined;
  reviewedAt?: Date | undefined;
  // When the app last read the report, for one signed without signal.
  readAt?: Date | undefined;
};

const certifiedBy = (d: DefectRecord, by: Date): ReviewedDefect =>
  d.resolvedAt && d.resolvedAt <= by
    ? { defectId: d.id, resolution: d.resolution, resolvedAt: d.resolvedAt.toISOString() }
    : { defectId: d.id, resolution: null, resolvedAt: null };

// The driver signs that they reviewed what the report says of the truck and
// trailers they have. A trailer dropped since is not theirs to sign for
// (396.13(c)). Undefined: no such report on their equipment.
export async function reviewReport(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: ReviewInput,
  now = new Date(),
): Promise<ReportRecord | undefined> {
  // Repairs wait, so what is certified holds still while it is written down.
  await lockFleet(tx);
  const given = checkedTime("reviewedAt", input.reviewedAt ?? now, now);
  const report = await findReport(tx, id);
  if (!report) return undefined;
  // Two phones' clocks differ a little.
  const near = given.getTime() >= report.inspectedAt.getTime() - CLOCK_SKEW_MS;
  const reviewedAt = given < report.inspectedAt && near ? report.inspectedAt : given;
  const readAt = input.readAt && input.readAt < reviewedAt ? input.readAt : reviewedAt;
  const window = reviewWindow(reviewedAt);
  const trucks = await trucksIn(tx, actor, window);
  const trailers = await trailersIn(tx, actor, trucks, window);
  const theirs = report.units.filter((u) =>
    u.truckId ? trucks.includes(u.truckId) : trailers.includes(u.trailerId as string),
  );
  if (!theirs.length) return undefined;
  const signer = await signerOf(tx, actor, input.driverId, window);
  if (reviewedAt < report.inspectedAt) throw badInput("reviewedAt", "is before the report was signed");
  const signed: string[] = [];
  let certified = true;
  for (const unit of theirs) {
    if (!unit.defects.length) continue;
    const defects = unit.defects.map((d) => certifiedBy(d.defect, readAt));
    const all = defects.every((d) => d.resolution !== null);
    const last = unit.reviews.filter((r) => r.driverId === signer.driverId).at(-1);
    if (last && sameReview(last.defects, defects)) continue;
    certified &&= all;
    await tx.insert(inspectionReview).values({
      unitId: unit.id,
      ...signer,
      signedName: input.signedName,
      statement: REVIEW_STATEMENT,
      reviewedAt,
      defects,
      certified: all,
      createdAt: now,
    });
    signed.push(unit.id);
    // Seen, so not asked about again one by one.
    const open = unit.defects.filter((d) => d.defect.status !== "resolved");
    if (open.length) {
      const seen = await tx
        .insert(maintenanceDefectAck)
        .values(
          open.map((d) => ({
            defectId: d.defectId,
            principalId: actor.principalId,
            driverId: signer.driverId,
            acknowledgedAt: reviewedAt,
          })),
        )
        .onConflictDoNothing({
          target: [
            maintenanceDefectAck.tenantId,
            maintenanceDefectAck.defectId,
            maintenanceDefectAck.principalId,
          ],
        })
        .returning({ defectId: maintenanceDefectAck.defectId });
      for (const s of seen) acknowledged(tx, actor, s.defectId, [signer.driverId]);
    }
  }
  if (!signed.length) return report;
  event(tx, actor, "reviewed", id, { driverId: signer.driverId, truckId: report.truckId, certified });
  return findReport(tx, id);
}

const sameReview = (a: ReviewedDefect[], b: ReviewedDefect[]) =>
  a.length === b.length &&
  a.every((x, i) => {
    const y = b[i];
    return x.defectId === y?.defectId && x.resolution === y.resolution && x.resolvedAt === y.resolvedAt;
  });

function awaitsReview(defects: ListedDefect[], reviews: ReviewRow[], last: boolean): boolean {
  if (!defects.length || !last) return false;
  return !reviews.some(
    (r) =>
      r.certified &&
      defects.every((d) => {
        const at = d.defect.resolvedAt;
        const then = r.defects.find((x) => x.defectId === d.defectId);
        return at !== null && then?.resolvedAt === at.toISOString();
      }),
  );
}

// ---- reads ----

// The last inspection that lists a defect on each truck or trailer, which is
// the one a driver reviews (396.13(b)). By when they were signed, so a report
// that comes late replaces nothing newer. Found once for each unit in scope (u
// is the inspection_unit): asking of every row whether a later one exists
// takes seconds on a truck with years of reports.
const lastWithDefects = (scope: SQL) => sql`(
  select distinct on (u.truck_id, u.trailer_id) u.id
  from inspection_unit u join inspection_report r on r.id = u.report_id
  where ${scope} and exists (select 1 from inspection_defect l where l.unit_id = u.id)
  order by u.truck_id, u.trailer_id, r.inspected_at desc, r.id desc)`;

// awaitsReview, for a filter: the reports with such a unit in scope. Moments
// are kept to the millisecond in a review.
const awaiting = (scope: SQL) => sql`(
  select unit.report_id from inspection_unit unit
  where unit.id in ${lastWithDefects(scope)} and not exists (
    select 1 from inspection_review signed
    where signed.unit_id = unit.id and signed.certified and not exists (
      select 1 from inspection_defect listed
      join maintenance_defect d on d.id = listed.defect_id
      where listed.unit_id = unit.id and not exists (
        select 1 from jsonb_array_elements(signed.defects) seen
        where seen->>'defectId' = d.id::text
          and (seen->>'resolvedAt')::timestamptz = date_trunc('milliseconds', d.resolved_at)))))`;

// The last inspection that lists a defect on each of these trucks and trailers.
async function lastUnits(
  db: Pick<Tx, "select">,
  on: Array<{ truckId: string | null; trailerId: string | null }>,
): Promise<Array<{ id: string; reportId: string }>> {
  const ids = (key: "truckId" | "trailerId") => [...new Set(on.flatMap((u) => u[key] ?? []))];
  const [trucks, trailers] = [ids("truckId"), ids("trailerId")];
  const scope = or(
    trucks.length ? inArray(sql`u.truck_id`, trucks) : undefined,
    trailers.length ? inArray(sql`u.trailer_id`, trailers) : undefined,
  );
  if (!scope) return [];
  return db
    .select({ id: inspectionUnit.id, reportId: inspectionUnit.reportId })
    .from(inspectionUnit)
    .where(sql`${inspectionUnit.id} in ${lastWithDefects(sql`(${scope})`)}`);
}

export async function findReports(db: Pick<Tx, "select">, ids: string[]): Promise<ReportRecord[]> {
  if (!ids.length) return [];
  const [rows, units] = await Promise.all([
    db
      .select({ report: inspectionReport, truckUnitNumber: truck.unitNumber, driverName: driver.name })
      .from(inspectionReport)
      .innerJoin(driver, eq(driver.id, inspectionReport.driverId))
      .innerJoin(truck, eq(truck.id, inspectionReport.truckId))
      .where(inArray(inspectionReport.id, ids)),
    db
      .select()
      .from(inspectionUnit)
      .where(inArray(inspectionUnit.reportId, ids))
      .orderBy(asc(inspectionUnit.reportId), asc(inspectionUnit.position)),
  ]);
  const unitIds = units.map((u) => u.id);
  if (!unitIds.length) return [];
  const [listed, reviews] = await Promise.all([
    db
      .select({
        row: inspectionDefect,
        certifiedByName: principal.displayName,
        vendor: maintenanceRecord.vendor,
      })
      .from(inspectionDefect)
      .innerJoin(maintenanceDefect, eq(maintenanceDefect.id, inspectionDefect.defectId))
      .leftJoin(principal, eq(principal.id, maintenanceDefect.resolvedBy))
      .leftJoin(maintenanceRecord, eq(maintenanceRecord.id, maintenanceDefect.maintenanceId))
      .where(inArray(inspectionDefect.unitId, unitIds))
      .orderBy(asc(inspectionDefect.unitId), asc(inspectionDefect.position)),
    db
      .select()
      .from(inspectionReview)
      .where(inArray(inspectionReview.unitId, unitIds))
      .orderBy(asc(inspectionReview.createdAt), asc(inspectionReview.id)),
  ]);
  const defects = new Map(
    (await findDefects(db, [...new Set(listed.map((l) => l.row.defectId))])).map((d) => [d.id, d]),
  );
  const faulty = new Set(listed.map((l) => l.row.unitId));
  const last = new Set(
    (
      await lastUnits(
        db,
        units.filter((u) => faulty.has(u.id)),
      )
    ).map((u) => u.id),
  );
  return ids.flatMap((id) => {
    const found = rows.find((r) => r.report.id === id);
    if (!found) return [];
    return [
      {
        ...found.report,
        truckUnitNumber: found.truckUnitNumber,
        driverName: found.driverName,
        units: units
          .filter((u) => u.reportId === id)
          .map((u) => {
            const own = listed
              .filter((l) => l.row.unitId === u.id)
              .map((l) => ({
                ...l.row,
                defect: defects.get(l.row.defectId) as DefectRecord,
                certifiedByName: l.certifiedByName,
                vendor: l.vendor,
              }));
            const signed = reviews.filter((r) => r.unitId === u.id);
            return {
              ...u,
              defects: own,
              reviews: signed,
              awaitsReview: awaitsReview(own, signed, last.has(u.id)),
            };
          }),
      },
    ];
  });
}

export const findReport = async (db: Pick<Tx, "select">, id: string): Promise<ReportRecord | undefined> =>
  (await findReports(db, [id]))[0];

export type ReportQuery = Paging &
  Place & {
    kind?: InspectionKind | undefined;
    truckId?: string | undefined;
    trailerId?: string | undefined;
    driverId?: string | undefined;
    withDefects?: boolean | undefined;
    awaitsReview?: boolean | undefined;
    from?: string | undefined;
    to?: string | undefined;
  };

const covers = (cond: SQL | undefined) =>
  sql`exists (select 1 from ${inspectionUnit} where ${inspectionUnit}.report_id = ${inspectionReport}.id and ${cond})`;

// Newest received first. truckId: the truck driven, whether or not the report
// covers it. from and to are days where the fleet is.
// What the list can be sorted by (src/http/sorting.ts).
const REPORT_SORTS = { inspectedAt: [byInstant(inspectionReport.inspectedAt)] };

export async function listReports(db: Pick<Tx, "select">, q: ReportQuery): Promise<Listed<ReportRecord>> {
  const zone = q.from || q.to ? await fleetZone(db) : "UTC";
  const lists = sql`exists (select 1 from ${inspectionUnit} join ${inspectionDefect}
    on ${inspectionDefect}.unit_id = ${inspectionUnit}.id
    where ${inspectionUnit}.report_id = ${inspectionReport}.id)`;
  // With a trailer named, what waits is that trailer.
  const waiting =
    q.awaitsReview === undefined
      ? undefined
      : awaiting(q.trailerId ? sql`u.trailer_id = ${q.trailerId}` : sql`true`);
  const filters = and(
    q.kind ? eq(inspectionReport.kind, q.kind) : undefined,
    q.truckId ? eq(inspectionReport.truckId, q.truckId) : undefined,
    q.trailerId ? covers(sql`${inspectionUnit}.trailer_id = ${q.trailerId}`) : undefined,
    q.driverId ? eq(inspectionReport.driverId, q.driverId) : undefined,
    waiting && sql`${inspectionReport.id} ${q.awaitsReview ? sql`in` : sql`not in`} ${waiting}`,
    q.withDefects === undefined ? undefined : q.withDefects ? lists : sql`not ${lists}`,
    q.from ? sql`${inspectionReport.inspectedAt} >= ${dayStart(q.from, zone)}` : undefined,
    q.to ? sql`${inspectionReport.inspectedAt} < ${dayEnd(q.to, zone)}` : undefined,
  );
  const by = sorting(inspectionReport.id, REPORT_SORTS, { ...q, order: "newest" });
  const rows = await db
    .select({ id: inspectionReport.id, key: by.key })
    .from(inspectionReport)
    .where(and(filters, by.after))
    .orderBy(...by.by)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: await findReports(
      db,
      rows.map((r) => r.id),
    ),
    total: await countOf(db, q, inspectionReport, filters),
    ...sortedBy(q, rows),
  };
}

// The last report that lists defects on each of these units, where a driver
// still has to sign that they reviewed it (396.13). Reports with nothing wrong
// need no review and do not stand in its way.
export async function reportsToReview(
  db: Pick<Tx, "select">,
  own: Pick<OwnEquipment, "truckId" | "trailerIds">,
): Promise<ReportRecord[]> {
  const last = await lastUnits(db, [
    { truckId: own.truckId, trailerId: null },
    ...own.trailerIds.map((trailerId) => ({ truckId: null, trailerId })),
  ]);
  const unitIds = new Set(last.map((l) => l.id));
  const reports = await findReports(db, [...new Set(last.map((l) => l.reportId))]);
  return reports.filter((r) => r.units.some((u) => unitIds.has(u.id) && u.awaitsReview));
}

// Whether a :self caller may read a report: one it signed (or its truck's, for
// a device), or one that covers a unit it drives now.
export function ownReport(p: SignedIn, own: OwnEquipment, r: ReportRecord): boolean {
  if (p.kind === "device" ? r.truckId === p.truckId : p.driverProfileId === r.driverId) return true;
  return r.units.some((u) =>
    u.truckId ? u.truckId === own.truckId : own.trailerIds.includes(u.trailerId as string),
  );
}
