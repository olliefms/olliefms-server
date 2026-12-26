import { and, count, eq, isNotNull, type SQL, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { refused } from "../cli/errors.js";
import { UNLINKED_ISSUER } from "../core/auth/directory.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import {
  accountingBook,
  blob,
  payPlan,
  principal,
  tenant,
  trip,
  v2ImportRecord,
} from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { holdDeletions, withoutRow } from "../documents/sweep.js";
import { queueGeocode } from "../facilities/store.js";
import { lockFleet } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { type DriverPayView, payOf } from "../policy/trips.js";
import { requireTenantId } from "../tenancy/context.js";
import { rowSecurityBypassed } from "../tenancy/rls.js";
import { deliveredAtOf } from "../trips/coverage.js";
import { findTrips, type TripRecord } from "../trips/store.js";
import {
  buildPlan,
  derivedId,
  type Issue,
  type PersonRef,
  type Plan,
  type PlanOptions,
  type V2Pay,
} from "./plan.js";
import { line, num, type Raw, V2_TABLES, type V2Export, when } from "./read.js";
import { officeRole } from "./roles.js";
import { IMPORTED, type ImportedTable, KEYLESS, type KeylessTable } from "./tables.js";

// Writes an import, or takes an earlier one back out, in the caller's
// transaction. Rows are inserted as they are: no store function runs, so
// nothing is announced (no event, notice, email or webhook) and no amount is
// worked out again. Every constraint of the schema still holds for them.

const IMPORT_LOCK = 0x76326d67;
const CHUNK = 400;
export const ROUNDING = "rounding";
const TABLES = Object.keys(IMPORTED) as ImportedTable[];
const name = (id: string) => sql.identifier(id);

export type Person = {
  kind: "fleet_user" | typeof DRIVER_KIND;
  name: string;
  email: string | null;
  role: string;
  extraScopes: string[];
  // Has an account here already, found by email.
  matched: boolean;
};
export type Imported = {
  plan: Plan;
  counts: Record<string, number>;
  people: Person[];
  // Trips v3 pays differently from v2.
  payDifferences: Array<{ tripNumber: string; v2: number; v3: number | null; why: string }>;
  replaced: number;
};

const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL): Promise<T[]> =>
  (await tx.execute<T>(query)).rows as unknown as T[];

async function insertAll(tx: Tx, table: PgTable, rows: readonly unknown[]) {
  for (let i = 0; i < rows.length; i += CHUNK) {
    await tx.insert(table).values(rows.slice(i, i + CHUNK) as never);
  }
}

// What a row looks like, apart from what the server changes on its own: a
// geocode, calculated miles, late notices.
function fingerprint(table: ImportedTable): SQL {
  const own = ["updated_at", "crew_since", "late_notified_at", "late_recovered", "late_closed"];
  let base = sql`to_jsonb(t) - ${sql.param(own)}::text[]`;
  if (table === "facility") {
    // A pin or time zone somebody set by hand counts; one the server found does not.
    const pin = [
      "lat",
      "lng",
      "geocode_status",
      "geocode_source",
      "geocoded_address",
      "geocoded_at",
      "moved_at",
    ];
    const zone = ["timezone", "timezone_source"];
    base = sql`${base}
      - (case when t.geocode_status = 'manual' then array[]::text[] else ${sql.param(pin)}::text[] end)
      - (case when t.timezone_source = 'manual' then array[]::text[] else ${sql.param(zone)}::text[] end)`;
  }
  const calculated = (column: string) =>
    sql` - (case when t.${name(`${column}_source`)} = 'calculated' then array[${column}, ${`${column}_source`}] else array[]::text[] end)`;
  // Null miles with no source, and calculated ones, read alike.
  const body =
    table === "load"
      ? sql`jsonb_strip_nulls(${base}${calculated("miles")})`
      : table === "trip"
        ? sql`jsonb_strip_nulls(${base}${calculated("loaded_miles")}${calculated("deadhead_miles")})
            || jsonb_build_object('trailers', (select jsonb_agg(x.trailer_id order by x.position) from trip_trailer x where x.trip_id = t.id))`
        : sql`jsonb_strip_nulls(${base})`;
  return sql`md5((${body})::text)`;
}

export const hasImport = async (tx: Pick<Tx, "select">) =>
  ((await tx.select({ n: count() }).from(v2ImportRecord))[0]?.n ?? 0) > 0;

// Tables holding rows no import made.
async function foreignRows(tx: Tx): Promise<string[]> {
  const found: string[] = [];
  for (const table of TABLES) {
    const [r] = await rowsOf<{ n: number }>(
      tx,
      sql`select count(*)::int as n from ${name(table)} t where not exists
        (select 1 from v2_import_record r where r.v3_table = ${table} and r.v3_id = t.id)`,
    );
    if (r?.n) found.push(`${r.n} in ${table}`);
  }
  return found;
}

// Rows of any other table that name an imported record: work done in v3 since.
async function dependents(tx: Tx): Promise<string[]> {
  const keys = await rowsOf<{ child: string; column: string; parent: string }>(
    tx,
    sql`select c.relname as child, a.attname as "column", p.relname as parent
      from pg_constraint k
      join pg_class c on c.oid = k.conrelid
      join pg_class p on p.oid = k.confrelid
      join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
      where k.contype = 'f' and array_length(k.conkey, 1) = 1
        and p.relname = any(${sql.param(TABLES)}::text[])
        and not (c.relname = any(${sql.param([...TABLES, ...Object.keys(KEYLESS), "document_access", "invoice_rendition"])}::text[]))`,
  );
  const found = new Set<string>();
  for (const k of keys) {
    const [r] = await rowsOf<{ n: number }>(
      tx,
      sql`select count(*)::int as n from ${name(k.child)} where ${name(k.column)} is not null`,
    );
    if (r?.n) found.add(`${r.n} in ${k.child}`);
  }
  return [...found];
}

async function changedRows(tx: Tx): Promise<string[]> {
  const found: string[] = [];
  for (const table of TABLES) {
    const [r] = await rowsOf<{ n: number }>(
      tx,
      sql`select count(*)::int as n from v2_import_record r left join ${name(table)} t on t.id = r.v3_id
        where r.v3_table = ${table} and (t.id is null or r.fingerprint is distinct from ${fingerprint(table)})`,
    );
    if (r?.n) found.push(`${r.n} in ${table}`);
  }
  return found;
}

async function removeEarlier(tx: Tx, discardChanges: boolean): Promise<number> {
  // Nobody edits a record between the check and its removal, or adds one that
  // names it. The company's own rows only: locking the tables would hold up
  // every company on the server.
  await lockFleet(tx);
  for (const table of TABLES) {
    await tx.execute(sql`select 1 from ${name(table)} order by id for update`);
  }
  const added = [...(await foreignRows(tx)), ...(await dependents(tx))];
  if (added.length) {
    throw refused(
      "work_since_import",
      `records have been added since the last import (${added.join(", ")}), and importing again would lose or orphan them`,
    );
  }
  if (!discardChanges) {
    const changed = await changedRows(tx);
    if (changed.length) {
      throw refused(
        "changed_since_import",
        `imported records have been changed since (${changed.join(", ")}); --discard-changes gives those changes up`,
      );
    }
  }
  // Made by looking at things: who opened a document, an invoice drawn as a PDF.
  // One that was sent has a delivery, which refused above.
  await tx.execute(sql`delete from invoice_rendition`);
  await tx.execute(sql`delete from document_access`);
  await tx.execute(sql`delete from invoice_load`);
  await tx.execute(sql`update trip set previous_trip_id = null where previous_trip_id is not null`);
  let removed = 0;
  for (const table of [...TABLES].reverse()) {
    const done = await tx.execute(
      sql`delete from ${name(table)} t using v2_import_record r where r.v3_table = ${table} and r.v3_id = t.id`,
    );
    removed += done.rowCount ?? 0;
  }
  await tx.delete(v2ImportRecord);
  return removed;
}

// What must hold before anything is written, or any file is stored.
export async function checkReady(tx: Tx, options: { replace: boolean }) {
  // Everything here trusts row-level security to keep to one company's rows.
  if ((await rowSecurityBypassed(tx)) && ((await tx.select({ n: count() }).from(tenant))[0]?.n ?? 0) > 1) {
    throw refused(
      "tenants_not_separated",
      "this server has several companies and its database role ignores row-level security, so an import could " +
        "reach another company's records; use an ordinary role (docs/operations/tenancy.md, Database role) or a server of its own",
    );
  }
  if ((await tx.select({ n: count() }).from(accountingBook))[0]?.n) {
    throw refused(
      "books_open",
      "this company's books are open in v3, so its past can no longer be brought in",
    );
  }
  // An import brings pay set on terminals, which counts for nothing once there
  // are plans: everyone would be paid by the company's.
  if ((await tx.select({ n: count() }).from(payPlan))[0]?.n) {
    throw refused(
      "pay_plans",
      "this company has pay plans, and v2's pay is set on terminals; import first, then move to pay plans",
    );
  }
  if (await hasImport(tx)) {
    if (!options.replace) {
      throw refused(
        "already_imported",
        "this company already has an import from v2; --replace takes it out and imports again",
      );
    }
    return;
  }
  const found = await foreignRows(tx);
  if (found.length) {
    throw refused(
      "not_empty",
      `this company already has records in v3 (${found.join(", ")}); import into a new one`,
    );
  }
}

async function peopleOf(tx: Tx, v2: V2Export, namespace: string) {
  const accounts = await tx
    .select({ id: principal.id, email: principal.email })
    .from(principal)
    .where(and(eq(principal.kind, "user"), eq(principal.status, "active"), isNotNull(principal.email)));
  const byEmail = new Map<string, string[]>();
  for (const a of accounts) {
    const key = (a.email as string).toLowerCase();
    byEmail.set(key, [...(byEmail.get(key) ?? []), a.id]);
  }
  const people: Person[] = [];
  const known = new Map<string, { id: string; name: string; matched: boolean }>();
  const add = (kind: Person["kind"], r: Raw, role: string, extraScopes: string[], active: boolean) => {
    const email = line(r.email)?.toLowerCase() ?? null;
    const same = email ? (byEmail.get(email) ?? []) : [];
    const matched = same.length === 1;
    const label = line(r.name) ?? email ?? "Unnamed person";
    known.set(`${kind}:${r.id}`, {
      id: matched
        ? (same[0] as string)
        : derivedId(namespace, "principal", `${kind}:${r.id}`, when(r.created_at) ?? new Date(0)),
      name: label,
      matched,
    });
    if (active) people.push({ kind, name: label, email, role, extraScopes, matched });
  };
  for (const u of v2.tables.fleet_users) {
    let extra: string[] = [];
    try {
      extra = JSON.parse(String(u.extra_scopes ?? "[]"));
    } catch {
      extra = [];
    }
    const role = officeRole(u.role);
    add("fleet_user", u, role, Array.isArray(extra) ? extra.map(String) : [], u.status === "active");
  }
  for (const d of v2.tables.drivers) add(DRIVER_KIND, d, DRIVER_KIND, [], d.status !== "inactive");
  const used = new Map<string, { id: string; name: string }>();
  const principalOf = (p: PersonRef): string => {
    const key = `${p.kind}:${p.id}`;
    const hit = known.get(key);
    if (hit?.matched) return hit.id;
    const made = hit ?? {
      id: derivedId(namespace, "principal", key, new Date(0)),
      name:
        p.kind === "importer"
          ? "OllieFMS v2 import"
          : `Deleted ${p.kind === DRIVER_KIND ? DRIVER_KIND : "user"} (v2)`,
    };
    used.set(key, made);
    return made.id;
  };
  return { people, used, principalOf };
}

export type ApplyOptions = Omit<PlanOptions, "namespace" | "principalOf"> & {
  replace: boolean;
  discardChanges: boolean;
  dryRun: boolean;
  // Where the files are that the import will name; null when it saves nothing.
  store: BlobStore | null;
};

// Files put in the store before this transaction were named by nothing, so a
// document purge could have taken them. From here until the import commits none
// is deleted.
async function requireStored(tx: Tx, store: BlobStore, files: string[]) {
  await holdDeletions(tx);
  for (let i = 0; i < files.length; i += CHUNK) {
    const loose = await withoutRow(tx, files.slice(i, i + CHUNK));
    for (let n = 0; n < loose.length; n += 16) {
      const there = await Promise.all(loose.slice(n, n + 16).map((sha) => store.has(sha)));
      if (there.includes(false)) throw new Error("a stored file was deleted during the import: run it again");
    }
  }
}

export async function applyImport(tx: Tx, v2: V2Export, o: ApplyOptions): Promise<Imported> {
  await lockForTenant(tx, IMPORT_LOCK);
  await checkReady(tx, o);
  const replaced = (await hasImport(tx)) ? await removeEarlier(tx, o.discardChanges) : 0;
  const namespace = requireTenantId();
  const { people, used, principalOf } = await peopleOf(tx, v2, namespace);
  const plan = buildPlan(v2, { ...o, namespace, principalOf });
  if (!o.dryRun && o.payFrom === null && plan.unsettled.length) {
    throw refused(
      "pay_from_needed",
      `v2 has ${plan.unsettled.length} trips and expenses it never marked as paid to drivers. Say which v3 still owes: ` +
        "--pay-from YYYY-MM-DD (that day and later), --pay-from all, or --pay-from none. A trial run lists them.",
    );
  }

  // People of the past: they sign nothing in v3 and hold no access. A disabled,
  // unlinked principal only says who did something.
  if (used.size) {
    await tx
      .insert(principal)
      .values(
        [...used.values()].map((p) => ({
          id: p.id,
          kind: "user" as const,
          issuer: UNLINKED_ISSUER,
          subject: p.id,
          status: "disabled" as const,
          displayName: p.name,
          name: p.name,
        })),
      )
      .onConflictDoNothing();
  }
  if (o.store)
    await requireStored(
      tx,
      o.store,
      [...plan.blobs.values()].map((f) => f.sha256),
    );
  const files = [...plan.blobs.values()].map((f) => ({
    sha256: f.sha256,
    size: f.size,
    mediaType: f.mediaType as "image/png",
  }));
  for (let i = 0; i < files.length; i += CHUNK) {
    await tx
      .insert(blob)
      .values(files.slice(i, i + CHUNK))
      .onConflictDoNothing();
  }
  const counts: Record<string, number> = {};
  for (const table of TABLES) {
    await insertAll(tx, IMPORTED[table], plan.rows[table]);
    counts[table] = plan.rows[table].length;
  }
  for (const table of Object.keys(KEYLESS) as KeylessTable[])
    await insertAll(tx, KEYLESS[table], plan.rows[table]);
  // The tables were as good as empty when Postgres last looked, after a trial
  // run above all: planned for that, the queries below can take many minutes.
  // This holds up no other write, only a vacuum or another import's analyze.
  await tx.execute(sql`analyze ${sql.join([...TABLES, ...Object.keys(KEYLESS)].map(name), sql`, `)}`);
  // Raw, so the trips keep the update time v2 gave them.
  for (const p of plan.previousTrips) {
    await tx.execute(sql`update trip set previous_trip_id = ${p.previousTripId} where id = ${p.id}`);
  }

  // The register: every v3 row made, and every v2 record as it was.
  const sources = new Map(V2_TABLES.map((t) => [t, new Map(v2.tables[t].map((r) => [r.id as string, r]))]));
  const placed = new Set<string>();
  const register: Array<typeof v2ImportRecord.$inferInsert> = [];
  for (const table of TABLES) {
    for (const row of plan.rows[table]) {
      const from = plan.origin.get(row.id);
      if (from) placed.add(`${from.table}:${from.id}`);
      register.push({
        v3Table: table,
        v3Id: row.id,
        v2Table: from?.table ?? null,
        v2Id: from?.id ?? null,
        source: from ? sources.get(from.table)?.get(from.id) : null,
      });
    }
  }
  for (const table of V2_TABLES) {
    for (const r of v2.tables[table]) {
      if (!placed.has(`${table}:${r.id}`)) register.push({ v2Table: table, v2Id: r.id as string, source: r });
    }
  }
  await insertAll(tx, v2ImportRecord, register);
  for (const table of TABLES) {
    await tx.execute(
      sql`update v2_import_record r set fingerprint = ${fingerprint(table)} from ${name(table)} t
        where r.v3_table = ${table} and r.v3_id = t.id`,
    );
  }
  if (!o.dryRun) for (const id of plan.toGeocode) await queueGeocode(tx, id);

  await checkTotals(tx, plan);
  await checkStatuses(tx, v2, plan);
  await checkBillable(tx, v2, plan);
  return { plan, counts, people, payDifferences: await comparePay(tx, plan), replaced };
}

// The money as the database now holds it, beside what v2 had. Any difference
// is a fault in this tool, so nothing is imported.
async function checkTotals(tx: Tx, plan: Plan) {
  const [r] = await rowsOf<Record<string, string>>(
    tx,
    sql`select (select coalesce(sum(total), 0) from invoice) as "Invoiced to customers",
      (select coalesce(sum(balance), 0) from invoice) as "Still owed by customers",
      (select coalesce(sum(amount), 0) from load_rate_item) as "Revenue on all loads",
      (select coalesce(sum(amount), 0) from settlement_line) as "Driver pay already settled",
      (select coalesce(sum(e.approved_amount), 0) from expense e join v2_import_record x
        on x.v3_table = 'expense' and x.v3_id = e.id and x.v2_table = 'expenses') as "Approved expenses"`,
  );
  for (const t of plan.totals) t.v3 = Number(r?.[t.label]);
  const wrong = plan.totals.filter((t) => Math.round(t.v2 * 100) !== Math.round(t.v3 * 100));
  if (wrong.length) {
    throw refused(
      "totals_differ",
      `the totals do not match, so nothing was imported: ${wrong.map((t) => `${t.label}: v2 ${t.v2.toFixed(2)}, v3 ${t.v3.toFixed(2)}`).join("; ")}`,
    );
  }
}

async function checkStatuses(tx: Tx, v2: V2Export, plan: Plan) {
  const now = new Map(
    (await tx.select({ id: trip.id, status: trip.status }).from(trip)).map((t) => [t.id, t.status]),
  );
  const was = new Map(v2.tables.trips.map((t) => [t.id as string, t]));
  for (const row of plan.rows.trip) {
    const from = plan.origin.get(row.id);
    const t = from && was.get(from.id);
    if (!t) continue;
    const want = t.status === "tonu" ? "cancelled" : t.status;
    const got = now.get(row.id);
    if (got !== want) {
      plan.issues.push({
        severity: "changed",
        code: "status",
        what: `was ${t.status} in v2 and is ${got} in v3`,
        record: `trip ${row.tripNumber}`,
        v2Id: from.id,
      } satisfies Issue);
    }
  }
}

// Loads v2 calls delivered that v3's own rule does not, so cannot invoice.
async function checkBillable(tx: Tx, v2: V2Export, plan: Plan) {
  const done = new Set(v2.tables.loads.filter((l) => l.status === "delivered").map((l) => l.id as string));
  const loads = plan.rows.load.filter(
    (l) => l.kind === "freight" && !l.cancelledAt && done.has(plan.origin.get(l.id)?.id ?? ""),
  );
  for (let i = 0; i < loads.length; i += CHUNK) {
    const part = loads.slice(i, i + CHUNK);
    const delivered = await deliveredAtOf(
      tx,
      part.map((l) => l.id),
    );
    for (const l of part) {
      if (delivered.get(l.id)) continue;
      plan.issues.push({
        severity: "check",
        code: "cannot_invoice",
        what: "was delivered in v2 but not billed; v3 cannot invoice it until a trip has left each of its deliveries",
        record: `load ${l.loadNumber}`,
        v2Id: plan.origin.get(l.id)?.id ?? null,
      });
    }
  }
}

const centsOf = (n: number) => Math.round(n * 100);

// Which parts of a trip's pay differ, in words.
function whyPay(v2: V2Pay, trip: TripRecord, v3: DriverPayView): string {
  const cancelled = trip.cancelledAt !== null;
  if (v3.total === null) {
    const missing = [
      v3.loaded.amount === null && trip.loadedMiles === null && "loaded miles",
      v3.deadhead.amount === null && trip.deadheadMiles === null && "deadhead miles",
    ].filter(Boolean);
    return missing.length ? `v2 has no ${missing.join(" or ")}, which it paid as 0` : "a rate is missing";
  }
  // v3 keeps miles to a tenth, so each kind can move by half a tenth's pay.
  const slack = (rate: number | null | undefined) => Math.ceil(5 * (rate ?? 0)) + 1;
  const off = (was: number, is: number | null, allowed: number) =>
    Math.abs(centsOf(was) - centsOf(is ?? 0)) > allowed;
  const why: string[] = [];
  if (off(v2.loaded, v3.loaded.amount, slack(v3.rates.loadedRatePerMile.value)))
    why.push(cancelled ? "cancelled: v3 pays no loaded miles for it" : "loaded miles");
  if (off(v2.deadhead, v3.deadhead.amount, slack(v3.rates.deadheadRatePerMile.value)))
    why.push("deadhead miles");
  if (off(v2.extraStops, v3.extraStops.amount, 0))
    why.push(cancelled ? "cancelled: v3 pays no extra stops for it" : "extra stops");
  if (off(v2.detention, v3.detention.amount, 1)) {
    const early = trip.stops.some(
      (s) => s.actualArrival && s.actualDeparture && s.plannedStart && s.actualArrival < s.plannedStart,
    );
    why.push(
      `detention ${v2.detention.toFixed(2)} in v2, ${(v3.detention.amount ?? 0).toFixed(2)} in v3${early ? ": it came early to a stop, and v3 counts from the appointment" : ""}`,
    );
  }
  return why.join("; ") || ROUNDING;
}

async function comparePay(tx: Tx, plan: Plan): Promise<Imported["payDifferences"]> {
  const found: Imported["payDifferences"] = [];
  for (let i = 0; i < plan.v2Pay.length; i += CHUNK) {
    const part = plan.v2Pay.slice(i, i + CHUNK);
    const records = new Map(
      (
        await findTrips(
          tx,
          part.map((p) => p.tripId),
        )
      ).map((t) => [t.id, t]),
    );
    for (const p of part) {
      const record = records.get(p.tripId);
      const crew = record?.drivers.find((d) => d.id === p.driverId);
      if (!record || !crew) continue;
      const now = payOf(record, crew);
      const v3 = num(now.total);
      if (v3 !== null && centsOf(v3) === centsOf(p.total)) continue;
      found.push({ tripNumber: p.tripNumber, v2: p.total, v3, why: whyPay(p, record, now) });
    }
  }
  return found;
}

export async function findOriginal(db: Pick<Tx, "select">, v2Id: string) {
  return db
    .select()
    .from(v2ImportRecord)
    .where(and(eq(v2ImportRecord.v2Id, v2Id), isNotNull(v2ImportRecord.source)));
}
export async function findByV3Id(db: Pick<Tx, "select">, v3Id: string) {
  return db.select().from(v2ImportRecord).where(eq(v2ImportRecord.v3Id, v3Id));
}
export async function findHistory(db: Pick<Tx, "select">, v2Id: string) {
  const rows = await db
    .select({ source: v2ImportRecord.source })
    .from(v2ImportRecord)
    .where(and(eq(v2ImportRecord.v2Table, "events"), sql`${v2ImportRecord.source}->>'entity_id' = ${v2Id}`))
    .orderBy(sql`${v2ImportRecord.source}->>'occurred_at'`);
  return rows.map((r) => r.source as Record<string, unknown>);
}
