import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type ComplianceEnforcement,
  type ComplianceKind,
  type ComplianceStatus,
  type CoverageType,
  complianceCoverage,
  complianceRecord,
  complianceSchedule,
  customer,
  documentLink,
  driver,
  trailer,
  trip,
  truck,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { complianceState } from "../http/problems.js";
import { type HolderKind, REQUIRED_IN, typeDef } from "./catalog.js";
import { badInput, setDocuments, unavailable } from "./links.js";

// Every write to compliance records: permits, filings and insurance policies
// (decisions PI1-PI15, docs/STATE_MACHINES.md section 44). A record's status
// is derived when read from its dates, its archive and whether a later record
// of the same paper replaces it (PI4); nothing stores it. A renewal is a new
// record naming the one it renews (PI5); the old one stays as history.

export const COMPLIANCE_KIND = "compliance_record" as const;

export type ComplianceRow = typeof complianceRecord.$inferSelect;
export type Coverage = {
  type: CoverageType;
  limit: number | null;
  aggregate: number | null;
  deductible: number | null;
};
export type Holder = { kind: HolderKind; id: string | null; label: string };
export type ComplianceRecordView = ComplianceRow & {
  status: ComplianceStatus;
  holder: Holder;
  label: string;
  coverages: Coverage[];
  documentIds: string[];
  // The live record that renews this one (renewedFromId points back).
  renewedById: string | null;
};

// What "today" is for status: the fleet's date and the notice window.
export type Clock = { today: string; noticeDays: number };

export type ComplianceFields = {
  name?: string | null | undefined;
  number?: string | null | undefined;
  issuer?: string | null | undefined;
  jurisdictions?: string[] | undefined;
  tripId?: string | null | undefined;
  validFrom?: string | null | undefined;
  expiresOn?: string | null | undefined;
  carryInCab?: boolean | undefined;
  enforcement?: ComplianceEnforcement | undefined;
  namedInsured?: string | null | undefined;
  agentName?: string | null | undefined;
  agentEmail?: string | null | undefined;
  agentPhone?: string | null | undefined;
  premium?: number | null | undefined;
  fmcsaFiling?: boolean | null | undefined;
  schedulesUnits?: boolean | undefined;
  schedulesDrivers?: boolean | undefined;
  notes?: string | null | undefined;
  coverages?: Coverage[] | undefined;
  documentIds?: string[] | undefined;
  archived?: boolean | undefined;
};

export type ComplianceInput = ComplianceFields & {
  kind: ComplianceKind;
  type: string;
  truckId?: string | undefined;
  trailerId?: string | undefined;
  driverId?: string | undefined;
  carrierId?: string | undefined;
};

export type RenewalInput = Omit<ComplianceFields, "archived" | "tripId" | "jurisdictions" | "enforcement">;

export type ComplianceWriter = {
  actor: SignedIn;
  mayAttach: (tx: Tx, documentId: string) => Promise<boolean>;
};

const event = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated",
  id: string,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, {
    type: `${COMPLIANCE_KIND}.${type}`,
    entityKind: COMPLIANCE_KIND,
    entityId: id,
    actor,
    payload,
  });

const money = (v: number | null | undefined) =>
  v === undefined ? undefined : v === null ? null : v.toFixed(2);
const num = (v: string | null) => (v === null ? null : Number(v));

type HeldBy = Pick<ComplianceRow, "truckId" | "trailerId" | "driverId"> & { carrierId?: string | null };
export const holderOf = (row: HeldBy) =>
  row.truckId
    ? { kind: "truck" as const, id: row.truckId }
    : row.trailerId
      ? { kind: "trailer" as const, id: row.trailerId }
      : row.driverId
        ? { kind: DRIVER_KIND, id: row.driverId }
        : row.carrierId
          ? { kind: "carrier" as const, id: row.carrierId }
          : { kind: "company" as const, id: null };

// The company's own: held by no truck, trailer, driver or carrier.
export const heldByCompany = and(
  isNull(complianceRecord.truckId),
  isNull(complianceRecord.trailerId),
  isNull(complianceRecord.driverId),
  isNull(complianceRecord.carrierId),
) as SQL;

// ---- status (PI4) ----

// Whether live record `s` stands for the same paper as `r` (the outer row):
// its explicit renewal; or the same kind and type (and name for other), or for
// insurance any policy with a coverage line of r's type (PI6), held by the
// same holder or by the company, for no trip or r's trip. The company's own
// paper doesn't stand in for a carrier's: a truck leased to one runs under
// that carrier's authority. For such a truck (`carrierId`), the carrier's
// stands in for the company's, the truck's, the trailer's and the driver's,
// where it is good for the same states.
const samePaper = (
  r: string,
  carrierId: string | null = null,
): SQL => sql`${sql.raw(`s.archived_at is null and s.id <> ${r}.id and (s.renewed_from_id = ${r}.id or (
    ((s.kind = ${r}.kind and s.type = ${r}.type and (${r}.type <> 'other' or lower(s.name) = lower(${r}.name)))
      or (${r}.kind = 'insurance' and s.kind = 'insurance' and ${r}.type <> 'other' and exists (
        select 1 from compliance_coverage c where c.record_id = s.id and c.type = ${r}.type)))
    and ((s.truck_id is not distinct from ${r}.truck_id and s.trailer_id is not distinct from ${r}.trailer_id
        and s.driver_id is not distinct from ${r}.driver_id and s.carrier_id is not distinct from ${r}.carrier_id)
      or (${r}.carrier_id is null
        and s.truck_id is null and s.trailer_id is null and s.driver_id is null and s.carrier_id is null)`)}
      ${
        carrierId
          ? sql`or (${sql.raw(r)}.carrier_id is null and s.carrier_id = ${carrierId}::uuid
        and ${sql.raw(`(s.jurisdictions = '{}' or ${r}.jurisdictions = '{}' or s.jurisdictions @> ${r}.jurisdictions)`)})`
          : sql``
      })
    ${sql.raw(`and (s.trip_id is null or s.trip_id is not distinct from ${r}.trip_id)))`)}`;

// A later record of the same paper that runs out later or never: it
// replaces `r` (renewed, no more reminders).
const replacedBy = (r: string) =>
  sql`exists (select 1 from compliance_record s where ${samePaper(r)}
    ${sql.raw(`and ${r}.expires_on is not null and (s.expires_on is null or s.expires_on > ${r}.expires_on)`)})`;

// Another record of the same paper in force on `day`.
const inForceElsewhere = (r: string, day: string, carrierId: string | null) =>
  sql`exists (select 1 from compliance_record s where ${samePaper(r, carrierId)}
    and (s.valid_from is null or s.valid_from <= ${day}::date)
    and (s.expires_on is null or s.expires_on >= ${day}::date))`;

const R = "compliance_record";
const statusSql = (clock: Clock) => sql<ComplianceStatus>`case
  when ${sql.raw(R)}.archived_at is not null then 'archived'
  when ${sql.raw(R)}.valid_from is not null and ${sql.raw(R)}.valid_from > ${clock.today}::date then 'pending'
  when ${sql.raw(R)}.expires_on is not null and ${sql.raw(R)}.expires_on < ${clock.today}::date
    then case when ${replacedBy(R)} then 'renewed' else 'expired' end
  when ${sql.raw(R)}.expires_on is not null
    and ${sql.raw(R)}.expires_on <= ${clock.today}::date + ${clock.noticeDays}::int
    and not ${replacedBy(R)} then 'expiring'
  else 'active' end`;

export const holderLabel = sql<string>`coalesce('Truck ' || ${truck.unitNumber}, 'Trailer ' || ${trailer.unitNumber}, ${driver.name}, ${customer.name}, 'Company')`;

// The longest notice window: anything inside it is expiring.
export const noticeWindow = (noticeDays: readonly number[]) => Math.max(0, ...noticeDays);

export const labelOf = (row: Pick<ComplianceRow, "kind" | "type" | "name">) =>
  row.name ?? typeDef(row.kind, row.type)?.label ?? row.type;

async function decorate(
  db: Pick<Tx, "select">,
  rows: Array<{ row: ComplianceRow; status: ComplianceStatus; holderLabel: string }>,
): Promise<ComplianceRecordView[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.row.id);
  const coverages = await db
    .select()
    .from(complianceCoverage)
    .where(inArray(complianceCoverage.recordId, ids))
    .orderBy(asc(complianceCoverage.position));
  const links = await db
    .select({ recordId: documentLink.complianceRecordId, documentId: documentLink.documentId })
    .from(documentLink)
    .where(inArray(documentLink.complianceRecordId, ids));
  const renewals = await db
    .select({ id: complianceRecord.id, from: complianceRecord.renewedFromId })
    .from(complianceRecord)
    .where(and(inArray(complianceRecord.renewedFromId, ids), isNull(complianceRecord.archivedAt)));
  return rows.map(({ row, status, holderLabel: label }) => {
    const h = holderOf(row);
    return {
      ...row,
      status,
      holder: { ...h, label },
      label: labelOf(row),
      coverages: coverages
        .filter((c) => c.recordId === row.id)
        .map((c) => ({
          type: c.type,
          limit: num(c.limitAmount),
          aggregate: num(c.aggregateAmount),
          deductible: num(c.deductible),
        })),
      documentIds: links.filter((l) => l.recordId === row.id).map((l) => l.documentId),
      renewedById: renewals.find((r) => r.from === row.id)?.id ?? null,
    };
  });
}

const selectWith = (db: Pick<Tx, "select">, clock: Clock) =>
  db
    .select({ row: complianceRecord, status: statusSql(clock), holderLabel })
    .from(complianceRecord)
    .leftJoin(truck, eq(truck.id, complianceRecord.truckId))
    .leftJoin(trailer, eq(trailer.id, complianceRecord.trailerId))
    .leftJoin(driver, eq(driver.id, complianceRecord.driverId))
    .leftJoin(customer, eq(customer.id, complianceRecord.carrierId));

export async function findComplianceRecord(
  db: Pick<Tx, "select">,
  id: string,
  clock: Clock,
): Promise<ComplianceRecordView | undefined> {
  const rows = await selectWith(db, clock).where(eq(complianceRecord.id, id));
  return (await decorate(db, rows))[0];
}

export type ComplianceQuery = Paging & {
  after?: string | undefined;
  kind?: ComplianceKind | undefined;
  type?: string | undefined;
  status?: ComplianceStatus | undefined;
  // The company's own records (no truck, trailer or driver).
  company?: boolean | undefined;
  truckId?: string | undefined;
  trailerId?: string | undefined;
  driverId?: string | undefined;
  carrierId?: string | undefined;
  // What counts for this truck today: its own, the company's and the ones of
  // the carrier it is leased to.
  forTruck?: { truckId: string; carrierId: string | null } | undefined;
  tripId?: string | undefined;
  // Runs out on or before this day.
  expiresBy?: string | undefined;
  // Archived ones are left out unless asked for (or status archived).
  archived?: "false" | "true" | "any" | undefined;
};

// Oldest first, by id.
export async function listComplianceRecords(
  db: Pick<Tx, "select">,
  q: ComplianceQuery,
  clock: Clock,
): Promise<Listed<ComplianceRecordView>> {
  const archived = q.status === "archived" ? "true" : (q.archived ?? "false");
  const filters = and(
    q.kind ? eq(complianceRecord.kind, q.kind) : undefined,
    q.type ? eq(complianceRecord.type, q.type) : undefined,
    q.status ? sql`${statusSql(clock)} = ${q.status}` : undefined,
    q.company ? heldByCompany : undefined,
    q.truckId ? eq(complianceRecord.truckId, q.truckId) : undefined,
    q.trailerId ? eq(complianceRecord.trailerId, q.trailerId) : undefined,
    q.driverId ? eq(complianceRecord.driverId, q.driverId) : undefined,
    q.carrierId ? eq(complianceRecord.carrierId, q.carrierId) : undefined,
    q.forTruck
      ? or(
          heldByCompany,
          eq(complianceRecord.truckId, q.forTruck.truckId),
          q.forTruck.carrierId ? eq(complianceRecord.carrierId, q.forTruck.carrierId) : undefined,
        )
      : undefined,
    q.tripId ? eq(complianceRecord.tripId, q.tripId) : undefined,
    q.expiresBy ? lte(complianceRecord.expiresOn, q.expiresBy) : undefined,
    archived === "false"
      ? isNull(complianceRecord.archivedAt)
      : archived === "true"
        ? isNotNull(complianceRecord.archivedAt)
        : undefined,
  );
  const rows = await selectWith(db, clock)
    .where(and(filters, q.after ? gt(complianceRecord.id, q.after) : undefined))
    .orderBy(asc(complianceRecord.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await decorate(db, rows), total: await countOf(db, q, complianceRecord, filters) };
}

// The papers a crew carries in the cab (PI13): live carryInCab records in
// force today or starting later, held by the company or by these holders,
// or permits for these trips; of each paper the one that runs out last.
export async function permitBookRecords(
  db: Pick<Tx, "select">,
  h: {
    truckId: string | null;
    trailerIds: string[];
    driverIds: string[];
    tripIds: string[];
    // The carrier the truck is leased to.
    carrierId: string | null;
  },
  clock: Clock,
): Promise<ComplianceRecordView[]> {
  const holders = [
    heldByCompany,
    h.truckId ? eq(complianceRecord.truckId, h.truckId) : undefined,
    h.trailerIds.length ? inArray(complianceRecord.trailerId, h.trailerIds) : undefined,
    h.driverIds.length ? inArray(complianceRecord.driverId, h.driverIds) : undefined,
    h.carrierId ? eq(complianceRecord.carrierId, h.carrierId) : undefined,
  ].filter((c): c is SQL => c !== undefined);
  const rows = await selectWith(db, clock)
    .where(
      and(
        isNull(complianceRecord.archivedAt),
        eq(complianceRecord.carryInCab, true),
        or(isNull(complianceRecord.expiresOn), sql`${complianceRecord.expiresOn} >= ${clock.today}::date`),
        or(
          h.tripIds.length ? inArray(complianceRecord.tripId, h.tripIds) : undefined,
          and(isNull(complianceRecord.tripId), or(...holders)),
        ),
      ),
    )
    .orderBy(asc(complianceRecord.kind), asc(complianceRecord.type), asc(complianceRecord.id));
  return decorate(db, theCarriersFirst(forBook(rows, clock.today), h.carrierId, clock.today));
}

// A truck leased to a carrier runs under its authority, so where both hold the
// same permit or filing the book shows the carrier's and not the company's: an
// officer handed both would ask which counts. Insurance stays: the company's
// own policy may cover what the carrier's doesn't. So does a permit for one
// trip, and one for states the carrier's is not good for.
function theCarriersFirst<T extends { row: ComplianceRow }>(
  rows: T[],
  carrierId: string | null,
  today: string,
): T[] {
  if (!carrierId) return rows;
  const paper = (r: ComplianceRow) =>
    [r.kind, r.type, r.type === "other" ? r.name?.toLowerCase() : ""].join("|");
  const theirs = rows.flatMap(({ row }) =>
    row.carrierId === carrierId && !row.tripId && (row.validFrom ?? "") <= today ? [row] : [],
  );
  const covered = (own: ComplianceRow) =>
    theirs.some(
      (r) =>
        paper(r) === paper(own) &&
        (!r.jurisdictions.length ||
          !own.jurisdictions.length ||
          own.jurisdictions.every((j) => r.jurisdictions.includes(j))),
    );
  return rows.filter(
    ({ row }) => row.kind === "insurance" || row.tripId || holderOf(row).kind !== "company" || !covered(row),
  );
}

// One per paper (kind, type, name, number, holder, trip): the one in force
// today that runs out last, else the one that starts soonest. A renewal
// that starts later never hides the paper good today.
function forBook<T extends { row: ComplianceRow }>(rows: T[], today: string): T[] {
  const byKey = new Map<string, T>();
  const inForce = (r: ComplianceRow) => !r.validFrom || r.validFrom <= today;
  const better = (a: ComplianceRow, b: ComplianceRow) => {
    if (inForce(a) !== inForce(b)) return inForce(a);
    if (inForce(a)) return (a.expiresOn ?? "9999") > (b.expiresOn ?? "9999");
    return (a.validFrom ?? "") < (b.validFrom ?? "");
  };
  for (const r of rows) {
    const key = [
      r.row.kind,
      r.row.type,
      r.row.name?.toLowerCase(),
      r.row.number?.toLowerCase(),
      r.row.truckId,
      r.row.trailerId,
      r.row.driverId,
      r.row.carrierId,
      r.row.tripId,
    ].join("|");
    const held = byKey.get(key);
    if (!held || better(r.row, held.row)) byKey.set(key, r);
  }
  return [...byKey.values()];
}

// ---- writes ----

const COLUMNS = [
  "name",
  "number",
  "issuer",
  "jurisdictions",
  "tripId",
  "validFrom",
  "expiresOn",
  "carryInCab",
  "enforcement",
  "namedInsured",
  "agentName",
  "agentEmail",
  "agentPhone",
  "fmcsaFiling",
  "schedulesUnits",
  "schedulesDrivers",
  "notes",
] as const;
const INSURANCE_ONLY = [
  "namedInsured",
  "agentName",
  "agentEmail",
  "agentPhone",
  "premium",
  "fmcsaFiling",
  "coverages",
] as const;

function columnsOf(f: ComplianceFields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of COLUMNS) if (f[key] !== undefined) out[key] = f[key];
  if (f.jurisdictions !== undefined) out.jurisdictions = [...new Set(f.jurisdictions)].sort();
  const p = money(f.premium);
  if (p !== undefined) out.premium = p;
  return out;
}

async function lockRow(tx: Tx, id: string): Promise<ComplianceRow | undefined> {
  const [row] = await tx.select().from(complianceRecord).where(eq(complianceRecord.id, id)).for("update");
  return row;
}

// The holder named must exist and not be archived; locked for share so an
// archive of it waits for this write.
export async function checkHolder(tx: Tx, holder: { kind: HolderKind; id: string | null }) {
  if (holder.id === null) return;
  const table =
    holder.kind === "truck"
      ? truck
      : holder.kind === "trailer"
        ? trailer
        : holder.kind === "carrier"
          ? customer
          : driver;
  const field = `${holder.kind}Id`;
  const [row] = await tx
    .select({ archivedAt: table.archivedAt })
    .from(table)
    .where(eq(table.id, holder.id))
    .for("share");
  if (!row) throw unavailable(field, `No ${holder.kind} ${holder.id}`);
  if (row.archivedAt) throw unavailable(field, `The ${holder.kind} is archived; restore it first`);
}

// A permit for a trip names one that exists and, when the permit is a
// truck's, that truck's trip.
async function checkTrip(tx: Tx, tripId: string, truckId: string | null) {
  const [row] = await tx.select({ id: trip.id, truckId: trip.truckId }).from(trip).where(eq(trip.id, tripId));
  if (!row) throw unavailable("tripId", `No trip ${tripId}`);
  if (truckId && row.truckId && row.truckId !== truckId) {
    throw unavailable("tripId", "That trip is another truck's");
  }
}

function checkShape(kind: ComplianceKind, type: string, f: ComplianceFields) {
  const def = typeDef(kind, type);
  if (!def) throw badInput("type", `${type} is not a ${kind} type; see GET /v1/compliance/types`);
  if (kind !== "insurance") {
    for (const key of INSURANCE_ONLY) {
      if (f[key] !== undefined && f[key] !== null) throw badInput(key, "only an insurance policy has this");
    }
    for (const key of ["schedulesUnits", "schedulesDrivers"] as const) {
      if (f[key]) throw badInput(key, "only an insurance policy has a schedule");
    }
  }
  if (f.tripId && !def.forTrip) throw badInput("tripId", `a ${def.label} is not for one trip`);
  if (f.coverages) {
    const types = f.coverages.map((c) => c.type);
    if (new Set(types).size !== types.length) throw badInput("coverages", "each coverage type once");
  }
  return def;
}

function checkDates(validFrom: string | null, expiresOn: string | null) {
  if (validFrom && expiresOn && validFrom > expiresOn) {
    throw badInput("expiresOn", "must be on or after validFrom");
  }
}

async function setCoverages(tx: Tx, id: string, list: Coverage[]) {
  await tx.delete(complianceCoverage).where(eq(complianceCoverage.recordId, id));
  if (!list.length) return;
  await tx.insert(complianceCoverage).values(
    list.map((c, i) => ({
      recordId: id,
      type: c.type,
      limitAmount: money(c.limit) ?? null,
      aggregateAmount: money(c.aggregate) ?? null,
      deductible: money(c.deductible) ?? null,
      position: i + 1,
    })),
  );
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  [...new Set(a)].sort().join() === [...new Set(b)].sort().join();
const sameCoverages = (a: Coverage[], b: Coverage[]) => JSON.stringify(a) === JSON.stringify(b);

export async function createComplianceRecord(
  tx: Tx,
  w: ComplianceWriter,
  input: ComplianceInput,
  clock: Clock,
  now = new Date(),
): Promise<ComplianceRecordView> {
  const named = [input.truckId, input.trailerId, input.driverId, input.carrierId].filter(
    (v) => v !== undefined,
  );
  if (named.length > 1) {
    throw badInput("truckId", "name at most one of truckId, trailerId, driverId and carrierId");
  }
  const holder = holderOf({
    truckId: input.truckId ?? null,
    trailerId: input.trailerId ?? null,
    driverId: input.driverId ?? null,
    carrierId: input.carrierId ?? null,
  });
  const def = checkShape(input.kind, input.type, input);
  if (!def.holders.includes(holder.kind)) {
    throw badInput(
      holder.kind === "company" ? "truckId" : `${holder.kind}Id`,
      `a ${def.label} is held by ${def.holders.join(" or ")}`,
    );
  }
  if (input.type === "other" && !input.name) throw badInput("name", "name the paper when its type is other");
  if ((input.schedulesUnits || input.schedulesDrivers) && holder.kind !== "company") {
    throw badInput("schedulesUnits", "only a company policy keeps a schedule");
  }
  checkDates(input.validFrom ?? null, input.expiresOn ?? null);
  await checkHolder(tx, holder);
  if (input.tripId) await checkTrip(tx, input.tripId, input.truckId ?? null);
  const [created] = await tx
    .insert(complianceRecord)
    .values({
      ...(columnsOf(input) as Partial<typeof complianceRecord.$inferInsert>),
      kind: input.kind,
      type: input.type,
      truckId: input.truckId ?? null,
      trailerId: input.trailerId ?? null,
      driverId: input.driverId ?? null,
      carrierId: input.carrierId ?? null,
      carryInCab: input.carryInCab ?? def.carryInCab,
      enforcement: input.enforcement ?? def.enforcement,
      archivedAt: input.archived ? now : null,
      createdBy: w.actor.principalId,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: complianceRecord.id });
  if (!created) throw new Error("createComplianceRecord: insert returned no row");
  if (input.coverages?.length) await setCoverages(tx, created.id, input.coverages);
  if (input.documentIds?.length)
    await setDocuments(tx, w, { complianceRecordId: created.id }, input.documentIds);
  event(tx, w.actor, "created", created.id, {
    kind: input.kind,
    type: input.type,
    holder: holder.kind,
    holderId: holder.id,
    tripId: input.tripId ?? null,
    expiresOn: input.expiresOn ?? null,
    renewedFromId: null,
  });
  return (await findComplianceRecord(tx, created.id, clock)) as ComplianceRecordView;
}

export async function updateComplianceRecord(
  tx: Tx,
  w: ComplianceWriter,
  id: string,
  patch: ComplianceFields,
  clock: Clock,
  now = new Date(),
): Promise<ComplianceRecordView | undefined> {
  const before = await lockRow(tx, id);
  if (!before) return undefined;
  const was = (await findComplianceRecord(tx, id, clock)) as ComplianceRecordView;
  checkShape(before.kind, before.type, patch);
  if (before.type === "other" && patch.name === null)
    throw badInput("name", "a paper of type other keeps its name");
  if ((patch.schedulesUnits || patch.schedulesDrivers) && holderOf(before).kind !== "company") {
    throw badInput("schedulesUnits", "only a company policy keeps a schedule");
  }
  const next = columnsOf(patch);
  const changed = Object.keys(next).filter((k) => {
    const old = (before as Record<string, unknown>)[k];
    const v = next[k];
    if (Array.isArray(old) && Array.isArray(v)) return !sameList(old as string[], v as string[]);
    return String(old ?? null) !== String(v ?? null);
  });
  const validFrom = (next.validFrom as string | null | undefined) ?? before.validFrom;
  const expiresOn = next.expiresOn !== undefined ? (next.expiresOn as string | null) : before.expiresOn;
  checkDates(patch.validFrom !== undefined ? (patch.validFrom ?? null) : validFrom, expiresOn);
  if (changed.includes("tripId") && next.tripId) await checkTrip(tx, next.tripId as string, before.truckId);
  const set: Record<string, unknown> = Object.fromEntries(changed.map((k) => [k, next[k]]));
  if (patch.archived !== undefined && patch.archived !== (before.archivedAt !== null)) {
    set.archivedAt = patch.archived ? now : null;
    changed.push("archived");
    if (!patch.archived) await checkHolder(tx, holderOf(before));
  }
  const coveragesChanged = patch.coverages !== undefined && !sameCoverages(patch.coverages, was.coverages);
  const docsChanged = patch.documentIds !== undefined && !sameList(patch.documentIds, was.documentIds);
  if (!changed.length && !coveragesChanged && !docsChanged) return was;
  if (changed.length) {
    try {
      await tx
        .update(complianceRecord)
        .set({ ...set, updatedAt: now })
        .where(eq(complianceRecord.id, id));
    } catch (e) {
      // Restoring a renewal whose original was renewed again since.
      const pg = pgErrorOf(e);
      if (pg.code === UNIQUE_VIOLATION && pg.constraint === "compliance_record_renewed_once") {
        throw complianceState("The record it renews already has another live renewal");
      }
      throw e;
    }
  } else {
    await tx.update(complianceRecord).set({ updatedAt: now }).where(eq(complianceRecord.id, id));
  }
  if (coveragesChanged) {
    await setCoverages(tx, id, patch.coverages as Coverage[]);
    changed.push("coverages");
  }
  if (docsChanged) {
    await setDocuments(tx, w, { complianceRecordId: id }, patch.documentIds as string[]);
    changed.push("documentIds");
  }
  const after = (await findComplianceRecord(tx, id, clock)) as ComplianceRecordView;
  event(tx, w.actor, "updated", id, changePayload(COMPLIANCE_KIND, was, after, changed));
  return after;
}

const dayAfter = (d: string) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

// A new record for the next term (PI5): holder, type, jurisdictions,
// coverages and settings carried over; validFrom defaults to the day after
// the old one runs out. The old record stays, and stops warning.
export async function renewComplianceRecord(
  tx: Tx,
  w: ComplianceWriter,
  id: string,
  input: RenewalInput,
  clock: Clock,
  now = new Date(),
): Promise<ComplianceRecordView | undefined> {
  const before = await lockRow(tx, id);
  if (!before) return undefined;
  if (before.archivedAt) throw complianceState("An archived record is not renewed; restore it first");
  const [taken] = await tx
    .select({ id: complianceRecord.id })
    .from(complianceRecord)
    .where(and(eq(complianceRecord.renewedFromId, id), isNull(complianceRecord.archivedAt)));
  if (taken) throw complianceState(`Already renewed by ${taken.id}`);
  checkShape(before.kind, before.type, input);
  const was = (await findComplianceRecord(tx, id, clock)) as ComplianceRecordView;
  const validFrom =
    input.validFrom !== undefined ? input.validFrom : before.expiresOn ? dayAfter(before.expiresOn) : null;
  // A paper that ran out on a day renews to one that does too, so it stays tracked.
  if (before.expiresOn && !input.expiresOn) throw badInput("expiresOn", "give the new term's last day");
  if (before.type === "other" && input.name !== undefined && !input.name) {
    throw badInput("name", "a paper of type other keeps its name");
  }
  const expiresOn = input.expiresOn ?? null;
  checkDates(validFrom, expiresOn);
  await checkHolder(tx, holderOf(before));
  const carried = {
    name: before.name,
    number: before.number,
    issuer: before.issuer,
    jurisdictions: before.jurisdictions,
    namedInsured: before.namedInsured,
    agentName: before.agentName,
    agentEmail: before.agentEmail,
    agentPhone: before.agentPhone,
    premium: before.premium,
    fmcsaFiling: before.fmcsaFiling,
    schedulesUnits: before.schedulesUnits,
    schedulesDrivers: before.schedulesDrivers,
    notes: before.notes,
    carryInCab: before.carryInCab,
  };
  const given = columnsOf(input);
  const [created] = await tx
    .insert(complianceRecord)
    .values({
      ...carried,
      ...(given as Partial<typeof complianceRecord.$inferInsert>),
      kind: before.kind,
      type: before.type,
      truckId: before.truckId,
      trailerId: before.trailerId,
      driverId: before.driverId,
      carrierId: before.carrierId,
      tripId: before.tripId,
      enforcement: before.enforcement,
      validFrom,
      expiresOn,
      renewedFromId: before.id,
      createdBy: w.actor.principalId,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: complianceRecord.id });
  if (!created) throw new Error("renewComplianceRecord: insert returned no row");
  const coverages = input.coverages ?? was.coverages;
  if (coverages.length) await setCoverages(tx, created.id, coverages);
  await carrySchedule(tx, w.actor, before.id, created.id, validFrom ?? clock.today);
  if (input.documentIds?.length)
    await setDocuments(tx, w, { complianceRecordId: created.id }, input.documentIds);
  const holder = holderOf(before);
  // The old record now names its renewal.
  const old = (await findComplianceRecord(tx, id, clock)) as ComplianceRecordView;
  event(tx, w.actor, "updated", id, changePayload(COMPLIANCE_KIND, was, old, ["renewedById"]));
  event(tx, w.actor, "created", created.id, {
    kind: before.kind,
    type: before.type,
    holder: holder.kind,
    holderId: holder.id,
    tripId: before.tripId,
    expiresOn,
    renewedFromId: before.id,
  });
  return (await findComplianceRecord(tx, created.id, clock)) as ComplianceRecordView;
}

// The schedule as the old term ends, listed on the renewal from its start
// (PI16): an entry removed by then is left off, one added later keeps its
// day, one removed later keeps its removal. A unit or driver archived since
// is left off; the rest are share locked, as checkHolder does.
async function carrySchedule(tx: Tx, actor: SignedIn, fromId: string, toId: string, startsOn: string) {
  const entries = await tx
    .select()
    .from(complianceSchedule)
    .where(
      and(
        eq(complianceSchedule.recordId, fromId),
        or(isNull(complianceSchedule.removedOn), sql`${complianceSchedule.removedOn} > ${startsOn}::date`),
      ),
    )
    .orderBy(asc(complianceSchedule.id));
  for (const e of entries) {
    const h = holderOf(e);
    const table = h.kind === "truck" ? truck : h.kind === "trailer" ? trailer : driver;
    const [held] = await tx
      .select({ archivedAt: table.archivedAt })
      .from(table)
      .where(eq(table.id, h.id as string))
      .for("share");
    if (!held || held.archivedAt) continue;
    const addedOn = e.addedOn > startsOn ? e.addedOn : startsOn;
    const [row] = await tx
      .insert(complianceSchedule)
      .values({
        recordId: toId,
        truckId: e.truckId,
        trailerId: e.trailerId,
        driverId: e.driverId,
        statedValue: e.statedValue,
        addedOn,
        removedOn: e.removedOn,
        createdBy: actor.principalId,
      })
      .returning();
    if (!row) continue;
    writeEvent(tx, {
      type: `${COMPLIANCE_KIND}.scheduled`,
      entityKind: COMPLIANCE_KIND,
      entityId: toId,
      actor,
      payload: {
        entryId: row.id,
        holder: h.kind,
        holderId: h.id,
        statedValue: row.statedValue === null ? null : Number(row.statedValue),
        addedOn: row.addedOn,
        removedOn: row.removedOn,
      },
    });
  }
}

// ---- dispatch (PI8, PI9) ----

export type TripCompliance = {
  tripId: string;
  truckId: string | null;
  trailerIds: string[];
  driverIds: string[];
  // The carrier the truck is leased to, whose papers it runs under.
  carrierId: string | null;
};

export type LapsedRecord = { kind: string; id: string; subject: string; item: string; expiresOn: string };

// The records that bear on a trip: the company's own, its truck's,
// trailers', drivers', the carrier's it is leased to, and any permit for this trip. A permit for another
// trip does not.
function appliesTo(t: TripCompliance): SQL {
  const holders = [
    heldByCompany,
    t.truckId ? eq(complianceRecord.truckId, t.truckId) : undefined,
    t.trailerIds.length ? inArray(complianceRecord.trailerId, t.trailerIds) : undefined,
    t.driverIds.length ? inArray(complianceRecord.driverId, t.driverIds) : undefined,
    t.carrierId ? eq(complianceRecord.carrierId, t.carrierId) : undefined,
  ].filter((c): c is SQL => c !== undefined);
  return and(
    isNull(complianceRecord.archivedAt),
    or(eq(complianceRecord.tripId, t.tripId), and(isNull(complianceRecord.tripId), or(...holders))),
  ) as SQL;
}

const bearing = (tx: Pick<Tx, "select">) =>
  tx
    .select({ row: complianceRecord, holderLabel })
    .from(complianceRecord)
    .leftJoin(truck, eq(truck.id, complianceRecord.truckId))
    .leftJoin(trailer, eq(trailer.id, complianceRecord.trailerId))
    .leftJoin(driver, eq(driver.id, complianceRecord.driverId))
    .leftJoin(customer, eq(customer.id, complianceRecord.carrierId));

// Records that refuse dispatch: enforcement block, run out before today, and
// nothing of the same paper for the same holder in force today.
export async function lapsedRecords(
  tx: Pick<Tx, "select">,
  t: TripCompliance,
  today: string,
): Promise<LapsedRecord[]> {
  const rows = await bearing(tx).where(
    and(
      appliesTo(t),
      eq(complianceRecord.enforcement, "block"),
      sql`${sql.raw(R)}.expires_on < ${today}::date`,
      sql`not ${inForceElsewhere(R, today, t.carrierId)}`,
    ),
  );
  return dedupe(rows).map(({ row, holderLabel: subject }) => ({
    kind: COMPLIANCE_KIND,
    id: row.id,
    subject,
    item: labelOf(row),
    expiresOn: row.expiresOn as string,
  }));
}

// One per paper and holder: the latest that ran out.
function dedupe<T extends { row: ComplianceRow }>(rows: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const r of rows) {
    const key = [
      r.row.kind,
      r.row.type,
      r.row.type === "other" ? r.row.name?.toLowerCase() : "",
      r.row.truckId,
      r.row.trailerId,
      r.row.driverId,
      r.row.carrierId,
      r.row.tripId,
    ].join("|");
    const held = byKey.get(key);
    // Null runs out never: it outlasts any date.
    if (!held || (held.row.expiresOn ?? "9999") < (r.row.expiresOn ?? "9999")) byKey.set(key, r);
  }
  return [...byKey.values()];
}

export type TripWindow = {
  firstDay: string | null;
  lastDay: string | null;
  // Each state the trip stops in (not skipped), uppercase, with the day of
  // its last stop there.
  states: Array<{ state: string; day: string | null }>;
  truckLabel: string | null;
};

// What dispatch warns of (PI9): a warn-only record run out; anything that
// runs out before the last appointment with no replacement in force by then;
// a stop in a weight-distance state with no permit for it; a permit for this
// trip whose dates miss the trip.
export async function complianceWarnings(
  tx: Pick<Tx, "select">,
  t: TripCompliance,
  w: TripWindow,
  today: string,
): Promise<string[]> {
  const out: string[] = [];
  // Blocking ones too: dispatch refuses by the lease of today, and this goes by
  // the one the trip starts under.
  const ranOut = await bearing(tx).where(
    and(
      appliesTo(t),
      sql`${sql.raw(R)}.expires_on < ${today}::date`,
      sql`not ${inForceElsewhere(R, today, t.carrierId)}`,
    ),
  );
  for (const { row, holderLabel: s } of dedupe(ranOut)) {
    out.push(`${s}: ${labelOf(row)} ran out on ${row.expiresOn}`);
  }
  if (w.lastDay) {
    const soon = await bearing(tx).where(
      and(
        appliesTo(t),
        sql`${sql.raw(R)}.expires_on >= ${today}::date and ${sql.raw(R)}.expires_on < ${w.lastDay}::date`,
        sql`not ${inForceElsewhere(R, w.lastDay, t.carrierId)}`,
      ),
    );
    for (const { row, holderLabel: s } of dedupe(soon)) {
      out.push(`${s}: ${labelOf(row)} runs out on ${row.expiresOn}, before the last appointment`);
    }
  }
  const forTrip = await tx
    .select()
    .from(complianceRecord)
    .where(and(eq(complianceRecord.tripId, t.tripId), isNull(complianceRecord.archivedAt)));
  // One that runs out too soon is said above; here, one that starts too late.
  for (const p of forTrip) {
    if (w.firstDay && p.validFrom && p.validFrom > w.firstDay) {
      out.push(`${labelOf(p)} for this trip starts on ${p.validFrom}, after the first stop`);
    }
  }
  const needed = REQUIRED_IN.flatMap((r) => {
    const at = w.states.find((s) => s.state === r.state);
    return at ? [{ ...r, day: at.day ?? w.firstDay ?? today }] : [];
  });
  if (needed.length) {
    // Only a fleet that keeps its papers here is told what is missing.
    const [any] = await tx
      .select({ id: complianceRecord.id })
      .from(complianceRecord)
      .where(isNull(complianceRecord.archivedAt))
      .limit(1);
    if (any) {
      for (const r of needed) {
        const day = r.day < today ? today : r.day;
        const [held] = await tx
          .select({ id: complianceRecord.id })
          .from(complianceRecord)
          .where(
            and(
              isNull(complianceRecord.archivedAt),
              eq(complianceRecord.kind, r.kind),
              eq(complianceRecord.type, r.type),
              or(
                heldByCompany,
                t.truckId ? eq(complianceRecord.truckId, t.truckId) : undefined,
                t.carrierId ? eq(complianceRecord.carrierId, t.carrierId) : undefined,
              ),
              sql`(${sql.raw(R)}.valid_from is null or ${sql.raw(R)}.valid_from <= ${day}::date)`,
              sql`(${sql.raw(R)}.expires_on is null or ${sql.raw(R)}.expires_on >= ${day}::date)`,
            ),
          )
          .limit(1);
        if (!held) {
          out.push(`A stop is in ${r.state}: no ${r.label} in force for ${w.truckLabel ?? "the truck"}`);
        }
      }
    }
  }
  return out;
}

// ---- the compliance scan (PI12) ----

export type ScanRecord = {
  id: string;
  subject: string;
  itemLabel: string;
  expiresOn: string;
  driverId: string | null;
  carryInCab: boolean;
  terminalId: string | null;
  kind: ComplianceKind;
  type: string;
  // A name given for type other.
  name: string | null;
  // A truck, trailer, driver or carrier by unit number or name; null: the company's.
  holder: { kind: Exclude<HolderKind, "company">; id: string; label: string } | null;
};

const namedHolder = (row: ComplianceRow, label: string | null): ScanRecord["holder"] => {
  const h = holderOf(row);
  return h.kind === "company" ? null : { ...h, label: label ?? "" };
};

// Live records with a date to run out on that nothing replaces yet.
export async function recordsToScan(db: Pick<Tx, "select">, today: string): Promise<ScanRecord[]> {
  const rows = await db
    .select({
      row: complianceRecord,
      holderLabel,
      terminalId: sql<
        string | null
      >`coalesce(${truck.terminalId}, ${trailer.terminalId}, ${driver.terminalId})`,
      holderName: sql<
        string | null
      >`coalesce(${truck.unitNumber}, ${trailer.unitNumber}, ${driver.name}, ${customer.name})`,
    })
    .from(complianceRecord)
    .leftJoin(truck, eq(truck.id, complianceRecord.truckId))
    .leftJoin(trailer, eq(trailer.id, complianceRecord.trailerId))
    .leftJoin(driver, eq(driver.id, complianceRecord.driverId))
    .leftJoin(customer, eq(customer.id, complianceRecord.carrierId))
    .where(
      and(
        isNull(complianceRecord.archivedAt),
        isNotNull(complianceRecord.expiresOn),
        sql`not ${replacedBy(R)}`,
        // A sold unit's or a departed driver's papers, and a permit for a
        // trip that is over, need no reminder.
        isNull(truck.archivedAt),
        isNull(trailer.archivedAt),
        isNull(driver.archivedAt),
        or(isNull(driver.terminatedOn), sql`${driver.terminatedOn} > current_date`),
        // A carrier's, while a truck is leased to it or is about to be.
        or(
          isNull(complianceRecord.carrierId),
          sql`exists (select 1 from carrier_lease l
            join carrier_lease_truck lt on lt.lease_id = l.id
            join truck k on k.id = lt.truck_id
            where l.carrier_id = ${sql.raw(R)}.carrier_id and l.archived_at is null and k.archived_at is null
              and (l.ends_on is null or l.ends_on >= ${today}::date)
              and (lt.removed_on is null or lt.removed_on > ${today}::date))`,
        ),
        or(
          isNull(complianceRecord.tripId),
          sql`exists (select 1 from trip t where t.id = ${sql.raw(R)}.trip_id and t.status not in ('completed', 'cancelled'))`,
        ),
      ),
    );
  return rows.map(({ row, holderLabel: subject, terminalId, holderName }) => ({
    id: row.id,
    kind: row.kind,
    type: row.type,
    name: row.name,
    holder: namedHolder(row, holderName),
    subject,
    itemLabel: labelOf(row),
    expiresOn: row.expiresOn as string,
    driverId: row.driverId,
    carryInCab: row.carryInCab,
    terminalId,
  }));
}
