import { type SQL, sql } from "drizzle-orm";
import { labelOf } from "../compliance/store.js";
import { hidePlaceholderAddresses } from "../core/auth/email.js";
import type { Tx } from "../db/client.js";
import { type AudienceKind, type ComplianceKind, type LinkKind, scaleTicket } from "../db/schema/index.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { ownTickets } from "../scaleTickets/reach.js";
import { carriedBy } from "../trips/coverage.js";

// What documents are about, in words: the records they are linked to, and the
// records that name them in a field of their own, such as a bill its scan
// (docs/design/document-lists.md). What of it a caller is told is decided in
// src/policy/documents.ts.

export const NAMING_KINDS = [
  "bill",
  "carrierStatement",
  "payment",
  "payAdjustment",
  "safetyRecord",
  "factoringNotice",
  "tollImport",
  "invoice",
] as const;
export type NamingKind = (typeof NAMING_KINDS)[number];
export type AboutKind = LinkKind | NamingKind;

// A record's name may begin with another's: a payment's with its customer's.
type Part = { kind: typeof DRIVER_KIND | "truck" | "trailer" | "customer" | "facility"; name: string };
export type About = {
  kind: AboutKind;
  id: string;
  parentId: string | null;
  of: Part | null;
  name: string | null;
  // Of the driver or truck asked for: what a :self scope reaches.
  own: boolean;
};

// Every record that names a document without a document_link: words is its own
// part of the name. A new column that refers to document goes here;
// test/integration/document-lists.test.ts fails for one that doesn't.
const day = (column: string) => sql.raw(`to_char(${column}, 'YYYY-MM-DD')`);
const plain = (column: string) => sql.raw(`replace(${column}, '_', ' ')`);
const words = (...parts: SQL[]) => sql`concat_ws(', ', ${sql.join(parts, sql`, `)})`;

type Naming = {
  kind: NamingKind;
  // The table, r here and in the rest, and its column that names the document.
  table: string;
  column: string;
  joins: string;
  id: string;
  parentId: string;
  of?: { kind: Part["kind"]; name: string };
  name: SQL;
};
export const NAMING: readonly Naming[] = [
  {
    kind: "bill",
    table: "bill",
    column: "document_id",
    joins: "join vendor v on v.id = r.vendor_id",
    id: "r.id",
    parentId: "r.vendor_id",
    name: words(sql`v.name`, sql`'bill ' || r.bill_number`),
  },
  {
    kind: "carrierStatement",
    table: "carrier_statement",
    column: "document_id",
    joins: "join customer c on c.id = r.customer_id",
    id: "r.id",
    parentId: "r.customer_id",
    of: { kind: "customer", name: "c.name" },
    name: words(sql`'statement ' || coalesce(r.statement_number, ${day("r.period_end")})`),
  },
  {
    kind: "payment",
    table: "payment",
    column: "document_id",
    joins: "join customer c on c.id = r.customer_id",
    id: "r.id",
    parentId: "r.customer_id",
    of: { kind: "customer", name: "c.name" },
    name: words(sql`'payment ' || coalesce(r.reference, ${day("r.received_on")})`),
  },
  {
    kind: "payAdjustment",
    table: "pay_adjustment",
    column: "document_id",
    joins: "join driver d on d.id = r.driver_id",
    id: "r.id",
    parentId: "r.driver_id",
    of: { kind: DRIVER_KIND, name: "d.name" },
    name: words(plain("r.kind"), day("r.occurred_on")),
  },
  {
    kind: "safetyRecord",
    table: "driver_safety_record",
    column: "document_id",
    joins: "join driver d on d.id = r.driver_id",
    id: "r.id",
    parentId: "r.driver_id",
    of: { kind: DRIVER_KIND, name: "d.name" },
    name: words(plain("r.kind"), day("r.occurred_on")),
  },
  {
    kind: "factoringNotice",
    table: "factor_notice",
    column: "document_id",
    joins: "join factor f on f.id = r.factor_id join customer c on c.id = r.customer_id",
    id: "r.factor_id",
    parentId: "r.customer_id",
    of: { kind: "customer", name: "c.name" },
    name: words(sql`'notice of assignment to ' || f.name`),
  },
  {
    kind: "factoringNotice",
    table: "factor_notice",
    column: "release_document_id",
    joins: "join factor f on f.id = r.factor_id join customer c on c.id = r.customer_id",
    id: "r.factor_id",
    parentId: "r.customer_id",
    of: { kind: "customer", name: "c.name" },
    name: words(sql`'release from ' || f.name`),
  },
  {
    kind: "tollImport",
    table: "toll_import",
    column: "document_id",
    joins: "join toll_account a on a.id = r.account_id",
    id: "r.id",
    parentId: "r.account_id",
    name: words(
      sql`a.name`,
      sql`coalesce('statement ' || coalesce(r.statement_number, ${day("r.statement_on")}), r.name, 'file')`,
    ),
  },
  // Sent with it, which its sendings go on saying whatever became of the links.
  {
    kind: "invoice",
    table: "(select distinct invoice_id, unnest(document_ids) as document_id from invoice_delivery)",
    column: "document_id",
    joins: "join invoice i on i.id = r.invoice_id",
    id: "i.id",
    parentId: "null::uuid",
    name: words(sql`i.invoice_number`),
  },
];

// Whether any record names the document of this id column. Audiences don't
// count: they say who reads it, not what it is about.
export const isNamed = (documentId: SQL): SQL =>
  sql`(${sql.join(
    [{ table: "document_link", column: "document_id" }, ...NAMING].map(
      (n) => sql`exists (select 1 from ${sql.raw(`${n.table} r where r.${n.column}`)} = ${documentId})`,
    ),
    sql` or `,
  )})`;

type Own = { driverId: string } | { truckId: string };
type Reads = Pick<Tx, "select" | "execute">;

type LinkRow = {
  document_id: string;
  kind: LinkKind;
  id: string;
  load_id: string | null;
  load_number: string | null;
  load_stop: number | null;
  trip_id: string | null;
  trip_number: string | null;
  trip_stop: number | null;
  driver: string | null;
  truck: string | null;
  trailer: string | null;
  customer: string | null;
  category: string | null;
  vendor: string | null;
  on_day: string | null;
  description: string | null;
  compliance_kind: ComplianceKind | null;
  compliance_type: string | null;
  compliance_name: string | null;
  compliance_number: string | null;
  ticket: string | null;
  scale: string | null;
  topic: string | null;
  facility_id: string | null;
  facility: string | null;
  lease_number: string | null;
  lease_start: string | null;
  own: boolean;
};

const spoken = (code: string | null) => code?.replaceAll("_", " ") ?? null;
const joined = (...parts: Array<string | null>) => parts.filter(Boolean).join(", ") || null;

function aboutLink(r: LinkRow): About {
  const unit: Part | null = r.truck
    ? { kind: "truck", name: r.truck }
    : r.trailer
      ? { kind: "trailer", name: r.trailer }
      : null;
  const it = (name: string | null, more: { parentId?: string | null; of?: Part | null } = {}): About => ({
    kind: r.kind,
    id: r.id,
    parentId: more.parentId ?? null,
    of: more.of ?? null,
    name,
    own: r.own,
  });
  const named: Record<LinkKind, () => About> = {
    load: () => it(r.load_number),
    loadStop: () => it(joined(r.load_number, `stop ${r.load_stop}`), { parentId: r.load_id }),
    trip: () => it(r.trip_number),
    tripStop: () => it(joined(r.trip_number, `stop ${r.trip_stop}`), { parentId: r.trip_id }),
    driver: () => it(r.driver),
    truck: () => it(r.truck),
    trailer: () => it(r.trailer),
    customer: () => it(r.customer),
    expense: () => it(joined(spoken(r.category), r.vendor, r.on_day)),
    maintenance: () => it(r.description, { of: unit }),
    defect: () => it(r.description, { of: unit }),
    complianceRecord: () =>
      it(
        joined(
          labelOf({
            kind: r.compliance_kind as ComplianceKind,
            type: r.compliance_type ?? "",
            name: r.compliance_name,
          }),
          r.compliance_number,
        ),
        {
          of:
            unit ??
            (r.driver
              ? { kind: DRIVER_KIND, name: r.driver }
              : r.customer
                ? { kind: "customer", name: r.customer }
                : null),
        },
      ),
    scaleTicket: () => it(joined(r.ticket ? `ticket ${r.ticket}` : "ticket", r.scale), { of: unit }),
    facilityTip: () =>
      it(`tip: ${spoken(r.topic)}`, {
        parentId: r.facility_id,
        of: r.facility ? { kind: "facility", name: r.facility } : null,
      }),
    lease: () =>
      it(`lease ${r.lease_number ?? `from ${r.lease_start}`}`, {
        of: r.customer ? { kind: "customer", name: r.customer } : null,
      }),
  };
  return named[r.kind]();
}

// The records these documents are linked to, in the order of their links.
async function linkedTo(db: Reads, ids: string[], own: Own | undefined, out: Map<string, About[]>) {
  const crew =
    own === undefined
      ? sql`false`
      : "driverId" in own
        ? sql`(tp.driver_id = ${own.driverId} or tp.co_driver_id = ${own.driverId})`
        : sql`tp.truck_id = ${own.truckId}`;
  const mine =
    own === undefined
      ? sql`false`
      : sql`coalesce(case
          when tp.id is not null then ${crew}
          when ld.id is not null then ${carriedBy(db, sql`ld.id`, own)}
          when ${scaleTicket.id} is not null then ${ownTickets(db, own)}
          when e.id is not null then ${"driverId" in own ? sql`e.driver_id = ${own.driverId}` : sql`false`}
        end, false)`;
  const { rows } = await db.execute<LinkRow>(sql`
    select l.document_id,
      case when l.load_id is not null then 'load'
        when l.load_stop_id is not null then 'loadStop'
        when l.trip_id is not null then 'trip'
        when l.trip_stop_id is not null then 'tripStop'
        when l.driver_id is not null then ${sql.raw(`'${DRIVER_KIND}'`)}
        when l.truck_id is not null then 'truck'
        when l.trailer_id is not null then 'trailer'
        when l.customer_id is not null then 'customer'
        when l.expense_id is not null then 'expense'
        when l.maintenance_id is not null then 'maintenance'
        when l.defect_id is not null then 'defect'
        when l.compliance_record_id is not null then 'complianceRecord'
        when l.scale_ticket_id is not null then 'scaleTicket'
        when l.facility_tip_id is not null then 'facilityTip'
        when l.lease_id is not null then 'lease' end as kind,
      coalesce(l.load_id, l.load_stop_id, l.trip_id, l.trip_stop_id, l.driver_id, l.truck_id, l.trailer_id,
        l.customer_id, l.expense_id, l.maintenance_id, l.defect_id, l.compliance_record_id, l.scale_ticket_id,
        l.facility_tip_id, l.lease_id) as id,
      ld.id as load_id, ld.load_number, ls.position as load_stop,
      tp.id as trip_id, tp.trip_number, ts.position as trip_stop,
      d.name as driver, tk.unit_number as truck, tl.unit_number as trailer, c.name as customer,
      e.category, e.vendor, ${day("e.incurred_on")} as on_day,
      coalesce(mr.description, md.description) as description,
      cr.kind as compliance_kind, cr.type as compliance_type, cr.name as compliance_name,
      cr.number as compliance_number,
      ${scaleTicket.ticketNumber} as ticket, ${scaleTicket.scaleCompany} as scale,
      ft.topic, f.id as facility_id, f.name as facility,
      cl.number as lease_number, ${day("cl.starts_on")} as lease_start,
      ${mine} as own
    from document_link l
      left join load_stop ls on ls.id = l.load_stop_id
      left join load ld on ld.id = coalesce(l.load_id, ls.load_id)
      left join trip_stop ts on ts.id = l.trip_stop_id
      left join trip tp on tp.id = coalesce(l.trip_id, ts.trip_id)
      left join expense e on e.id = l.expense_id
      left join maintenance_record mr on mr.id = l.maintenance_id
      left join maintenance_defect md on md.id = l.defect_id
      left join compliance_record cr on cr.id = l.compliance_record_id
      left join ${scaleTicket} on ${scaleTicket.id} = l.scale_ticket_id
      left join facility_tip ft on ft.id = l.facility_tip_id
      left join facility f on f.id = ft.facility_id
      left join driver d on d.id = coalesce(l.driver_id, cr.driver_id)
      left join truck tk on tk.id = coalesce(l.truck_id, mr.truck_id, md.truck_id, cr.truck_id, ${scaleTicket.truckId})
      left join trailer tl on tl.id = coalesce(l.trailer_id, mr.trailer_id, md.trailer_id, cr.trailer_id)
      left join carrier_lease cl on cl.id = l.lease_id
      left join customer c on c.id = coalesce(l.customer_id, cr.carrier_id, cl.carrier_id)
    where l.document_id in ${ids}
    order by l.id`);
  for (const r of rows) out.get(r.document_id)?.push(aboutLink(r));
}

async function namedBy(db: Reads, ids: string[], out: Map<string, About[]>) {
  const { rows } = await db.execute<{
    document_id: string;
    kind: NamingKind;
    id: string;
    parent_id: string | null;
    of_kind: Part["kind"] | null;
    of_name: string | null;
    name: string;
  }>(
    sql`${sql.join(
      NAMING.map(
        (n) => sql`select ${sql.raw(`r.${n.column}`)} as document_id, ${sql.raw(`'${n.kind}'`)} as kind,
        ${sql.raw(n.id)} as id, ${sql.raw(n.parentId)} as parent_id,
        ${sql.raw(n.of ? `'${n.of.kind}'` : "null")}::text as of_kind,
        ${sql.raw(n.of ? n.of.name : "null")}::text as of_name, ${n.name} as name
        from ${sql.raw(`${n.table} r ${n.joins} where r.${n.column}`)} in ${ids}`,
      ),
      sql` union all `,
    )} order by kind, id, name`,
  );
  for (const r of rows) {
    out.get(r.document_id)?.push({
      kind: r.kind,
      id: r.id,
      parentId: r.parent_id,
      of: r.of_kind && r.of_name !== null ? { kind: r.of_kind, name: r.of_name } : null,
      name: r.name || null,
      own: false,
    });
  }
}

export type DocumentNames = {
  // By document.
  about: Map<string, About[]>;
  // By principal: who uploaded them. A truck's tablet is its truck's unit
  // number, as on events (src/events/names.ts).
  people: Map<string, string>;
  // By `<kind>:<id>`.
  audience: Map<string, string>;
};

export async function namesOfDocuments(
  db: Reads,
  docs: ReadonlyArray<{
    id: string;
    uploadedBy: string;
    links: readonly unknown[];
    audience: ReadonlyArray<{ kind: AudienceKind; id?: string | undefined }>;
  }>,
  // The driver or truck of a caller with their own documents only: they are
  // told of links alone, since a record they don't see may be about them.
  own: Own | "nobody" | undefined,
): Promise<DocumentNames> {
  const about = new Map<string, About[]>(docs.map((d) => [d.id, []]));
  const names: DocumentNames = { about, people: new Map(), audience: new Map() };
  if (docs.length === 0) return names;
  const linked = docs.filter((d) => d.links.length > 0).map((d) => d.id);
  if (linked.length) await linkedTo(db, linked, own === "nobody" ? undefined : own, about);
  if (own === undefined) await namedBy(db, [...about.keys()], about);
  const people = await db.execute<{ id: string; name: string | null }>(sql`
    select p.id, case when v.id is null then p.display_name else tk.unit_number end as name
    from principal p left join device v on v.id = p.id left join truck tk on tk.id = v.truck_id
    where p.id in ${[...new Set(docs.map((d) => d.uploadedBy))]}`);
  for (const r of people.rows) if (r.name !== null) names.people.set(r.id, hidePlaceholderAddresses(r.name));
  const audience = docs.flatMap((d) => d.audience.flatMap((a) => (a.id ? [a.id] : [])));
  if (audience.length) {
    const { rows } = await db.execute<{ key: string; name: string }>(sql`
      select ${sql.raw(`'${DRIVER_KIND}:'`)} || id as key, name from driver where id in ${audience}
      union all select 'terminal:' || id, name from terminal where id in ${audience}
      union all select 'truck:' || id, unit_number from truck where id in ${audience}
      union all select 'trailer:' || id, unit_number from trailer where id in ${audience}`);
    for (const r of rows) names.audience.set(r.key, r.name);
  }
  return names;
}
