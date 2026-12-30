import { and, eq, gte, ilike, isNotNull, isNull, not, or, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  carrierLease,
  customer,
  getTenantSetting,
  type InvoiceDeliveryMethod,
  setTenantSetting,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { fleetToday } from "../fleet/common.js";
import type { Address } from "../http/address.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { customerUnavailable, leaseState, nameTaken } from "../http/problems.js";
import { naturally, type Place, sortedBy, sorting } from "../http/sorting.js";
import { type CarrierProfileInput, carrierColumns, carrierProfileOf } from "./carrier.js";

// Every write to the customer table. Each runs in its caller's transaction
// and queues its one event, which the journal writes at commit. Names are unique among active customers, ignoring
// case; the unique index decides, and its refusal is 409 name-taken.

export const CUSTOMER_KIND = "customer" as const;

export type CustomerRow = typeof customer.$inferSelect;

export type CustomerInput = {
  name: string;
  billingAddress?: Address | null | undefined;
  invoiceEmails?: string[] | undefined;
  phone?: string | null | undefined;
  paymentTermsDays?: number | null | undefined;
  creditLimit?: number | null | undefined;
  mcNumber?: string | null | undefined;
  dotNumber?: string | null | undefined;
  // What it has as a carrier the company is leased to; only the fields given
  // change, null clears them all.
  carrier?: CarrierProfileInput | null | undefined;
  notes?: string | null | undefined;
  // Left out on create: the fleet's default (documentDefaults).
  requiredDocuments?: string[] | undefined;
  podFromBol?: boolean | undefined;
  arrivalGraceMinutes?: number | null | undefined;
  // How invoices reach it (decision IV1); only the fields given change.
  invoiceDelivery?: InvoiceDeliveryInput | undefined;
};

export type InvoiceDeliveryInput = {
  method?: InvoiceDeliveryMethod | null | undefined;
  autoSend?: boolean | undefined;
  attachments?: "combined" | "separate" | undefined;
  portalUrl?: string | null | undefined;
  portalNotes?: string | null | undefined;
};

const DELIVERY_COLUMNS = {
  method: "invoiceDeliveryMethod",
  autoSend: "invoiceAutoSend",
  attachments: "invoiceAttachments",
  portalUrl: "invoicePortalUrl",
  portalNotes: "invoicePortalNotes",
} as const;

export type CustomerPatch = { [K in keyof CustomerInput]?: CustomerInput[K] | undefined } & {
  archived?: boolean | undefined;
};

const PLAIN = [
  "name",
  "phone",
  "paymentTermsDays",
  "mcNumber",
  "dotNumber",
  "notes",
  "podFromBol",
  "arrivalGraceMinutes",
] as const;

// The required documents a new customer gets when it names none (review D3):
// kept in the tenant_setting table, changed through PUT /v1/settings/required-documents.
export const DOCUMENT_DEFAULTS_KEY = "documents.required_default";
export type DocumentDefaults = { requiredDocuments: string[]; podFromBol: boolean };

export async function documentDefaults(db: Pick<Tx, "select">): Promise<DocumentDefaults> {
  const value = (await getTenantSetting<Partial<DocumentDefaults>>(db, DOCUMENT_DEFAULTS_KEY)) ?? {};
  return { requiredDocuments: value.requiredDocuments ?? [], podFromBol: value.podFromBol ?? false };
}

export async function setDocumentDefaults(
  tx: Tx,
  actor: SignedIn,
  value: DocumentDefaults,
): Promise<DocumentDefaults> {
  const before = await documentDefaults(tx);
  await setTenantSetting(tx, DOCUMENT_DEFAULTS_KEY, value);
  if (JSON.stringify(before) !== JSON.stringify(value)) {
    writeEvent(tx, {
      type: "document_defaults.updated",
      entityKind: "document_defaults",
      entityId: DOCUMENT_DEFAULTS_KEY,
      actor,
      payload: { changed: [DOCUMENT_DEFAULTS_KEY], before: { ...before }, after: { ...value } },
    });
  }
  return value;
}

const moneyColumn = (amount: number | null) => (amount === null ? null : amount.toFixed(2));
const sameMoney = (a: string | null, b: string | null) =>
  (a === null ? null : Number(a)) === (b === null ? null : Number(b));

const addressColumns = (a: Address | null) => ({
  billingLine1: a?.line1 ?? null,
  billingLine2: a?.line2 ?? null,
  billingCity: a?.city ?? null,
  billingState: a?.state ?? null,
  billingPostalCode: a?.postalCode ?? null,
  billingCountry: a?.country ?? null,
});

export function billingAddressOf(row: CustomerRow): Address | null {
  if (row.billingLine1 === null) return null;
  return {
    line1: row.billingLine1,
    line2: row.billingLine2,
    city: row.billingCity ?? "",
    state: row.billingState ?? "",
    postalCode: row.billingPostalCode,
    country: row.billingCountry ?? "",
  };
}

async function guardName<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code === UNIQUE_VIOLATION && constraint === "customer_name_active") {
      throw nameTaken("An active customer has this name");
    }
    throw err;
  }
}

const customerEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated",
  id: string,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, {
    type: `${CUSTOMER_KIND}.${type}`,
    entityKind: CUSTOMER_KIND,
    entityId: id,
    actor,
    payload,
  });

export async function createCustomer(tx: Tx, actor: SignedIn, input: CustomerInput): Promise<CustomerRow> {
  const defaults =
    input.requiredDocuments === undefined || input.podFromBol === undefined
      ? await documentDefaults(tx)
      : null;
  const [row] = await guardName(
    tx
      .insert(customer)
      .values({
        name: input.name,
        ...addressColumns(input.billingAddress ?? null),
        invoiceEmails: input.invoiceEmails ?? [],
        phone: input.phone ?? null,
        paymentTermsDays: input.paymentTermsDays ?? null,
        creditLimit: moneyColumn(input.creditLimit ?? null),
        mcNumber: input.mcNumber ?? null,
        dotNumber: input.dotNumber ?? null,
        ...(input.carrier ? carrierColumns(input.carrier) : {}),
        notes: input.notes ?? null,
        requiredDocuments: input.requiredDocuments ?? defaults?.requiredDocuments ?? [],
        podFromBol: input.podFromBol ?? defaults?.podFromBol ?? false,
        arrivalGraceMinutes: input.arrivalGraceMinutes ?? null,
        invoiceDeliveryMethod: input.invoiceDelivery?.method ?? null,
        invoiceAutoSend: input.invoiceDelivery?.autoSend ?? false,
        invoiceAttachments: input.invoiceDelivery?.attachments ?? "combined",
        invoicePortalUrl: input.invoiceDelivery?.portalUrl ?? null,
        invoicePortalNotes: input.invoiceDelivery?.portalNotes ?? null,
        createdBy: actor.principalId,
      })
      .returning(),
  );
  if (!row) throw new Error("createCustomer: insert returned no row");
  customerEvent(tx, actor, "created", row.id, { name: row.name });
  return row;
}

const sameAddress = (a: Address | null, b: Address | null) => JSON.stringify(a) === JSON.stringify(b);

// The customer as it is after the patch, or undefined when there is none. A
// patch that changes nothing writes nothing. Archiving leaves its loads as
// they are; an archived customer only gets no new ones.
export async function updateCustomer(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: CustomerPatch,
  now = new Date(),
): Promise<CustomerRow | undefined> {
  const [before] = await tx.select().from(customer).where(eq(customer.id, id)).for("update");
  if (!before) return undefined;
  const next: Partial<CustomerRow> = {};
  const changed: string[] = [];
  for (const key of PLAIN) {
    const value = patch[key];
    if (value !== undefined && value !== before[key]) {
      (next as Record<string, unknown>)[key] = value;
      changed.push(key);
    }
  }
  if (patch.billingAddress !== undefined && !sameAddress(patch.billingAddress, billingAddressOf(before))) {
    Object.assign(next, addressColumns(patch.billingAddress));
    changed.push("billingAddress");
  }
  if (
    patch.invoiceEmails !== undefined &&
    patch.invoiceEmails.join("\u0000") !== before.invoiceEmails.join("\u0000")
  ) {
    next.invoiceEmails = patch.invoiceEmails;
    changed.push("invoiceEmails");
  }
  if (
    patch.requiredDocuments !== undefined &&
    patch.requiredDocuments.join("\u0000") !== before.requiredDocuments.join("\u0000")
  ) {
    next.requiredDocuments = patch.requiredDocuments;
    changed.push("requiredDocuments");
  }
  if (patch.carrier !== undefined) {
    const columns = carrierColumns(patch.carrier);
    if (
      JSON.stringify(carrierProfileOf({ ...before, ...columns })) !== JSON.stringify(carrierProfileOf(before))
    ) {
      Object.assign(next, columns);
      changed.push("carrier");
    }
  }
  if (patch.creditLimit !== undefined && !sameMoney(moneyColumn(patch.creditLimit), before.creditLimit)) {
    next.creditLimit = moneyColumn(patch.creditLimit);
    changed.push("creditLimit");
  }
  if (patch.invoiceDelivery) {
    let any = false;
    for (const [key, column] of Object.entries(DELIVERY_COLUMNS) as Array<
      [keyof InvoiceDeliveryInput, (typeof DELIVERY_COLUMNS)[keyof typeof DELIVERY_COLUMNS]]
    >) {
      const value = patch.invoiceDelivery[key];
      if (value !== undefined && value !== before[column]) {
        (next as Record<string, unknown>)[column] = value;
        any = true;
      }
    }
    if (any) changed.push("invoiceDelivery");
  }
  if (patch.archived !== undefined && patch.archived !== (before.archivedAt !== null)) {
    if (patch.archived) await assertNotLeasedTo(tx, id, now);
    next.archivedAt = patch.archived ? now : null;
    changed.push("archived");
  }
  if (!changed.length) return before;
  const [row] = await guardName(tx.update(customer).set(next).where(eq(customer.id, id)).returning());
  if (!row) throw new Error("updateCustomer: update returned no row");
  customerEvent(tx, actor, "updated", row.id, changePayload(CUSTOMER_KIND, before, row, changed));
  return row;
}

// A carrier's papers can't be renewed once it is archived, so it stays while
// a lease to it runs or is to come. The caller holds its row lock, which a new
// lease waits for.
async function assertNotLeasedTo(tx: Tx, id: string, now: Date) {
  const today = await fleetToday(tx, now);
  const [lease] = await tx
    .select({ id: carrierLease.id })
    .from(carrierLease)
    .where(
      and(
        eq(carrierLease.carrierId, id),
        isNull(carrierLease.archivedAt),
        or(isNull(carrierLease.endsOn), gte(carrierLease.endsOn, today)),
      ),
    )
    .limit(1);
  if (lease) throw leaseState("You have a lease to this carrier; end it first");
}

// The customer a load is to be billed to: it must exist and, for a load
// newly given it, be active. Share locked, so archiving it waits for this
// transaction.
export async function customerFor(tx: Tx, customerId: string, active: boolean): Promise<CustomerRow> {
  const [row] = await tx.select().from(customer).where(eq(customer.id, customerId)).for("share");
  if (!row) throw customerUnavailable("No customer has this id");
  if (active && row.archivedAt !== null) {
    throw customerUnavailable("The customer is archived; restore it first");
  }
  return row;
}

export async function findCustomer(db: Pick<Tx, "select">, id: string): Promise<CustomerRow | undefined> {
  const [row] = await db.select().from(customer).where(eq(customer.id, id));
  return row;
}

const containing = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

// Has details of a carrier, or a lease or a paper of its own.
const isCarrier = sql`(num_nonnulls(${customer.carrierLegalName}, ${customer.carrierScac}, ${customer.carrierLine1},
    ${customer.carrierPhone}, ${customer.carrierEmail}) > 0
  or exists (select 1 from carrier_lease l where l.carrier_id = "customer"."id" and l.archived_at is null)
  or exists (select 1 from compliance_record r where r.carrier_id = "customer"."id" and r.archived_at is null))`;

// What the list can be sorted by (src/http/sorting.ts).
const CUSTOMER_SORTS = { name: [naturally(customer.name)] };

export async function listCustomers(
  db: Pick<Tx, "select">,
  q: Paging &
    Place & {
      archived: "false" | "true" | "any";
      q?: string | undefined;
      // Carriers the company is or was leased to, or the rest.
      carrier?: boolean | undefined;
    },
): Promise<Listed<CustomerRow>> {
  const filters = and(
    q.archived === "false" ? isNull(customer.archivedAt) : undefined,
    q.archived === "true" ? isNotNull(customer.archivedAt) : undefined,
    q.q ? ilike(customer.name, containing(q.q)) : undefined,
    q.carrier === undefined ? undefined : q.carrier ? isCarrier : not(isCarrier),
  );
  const by = sorting(customer.id, CUSTOMER_SORTS, q);
  const rows = await db
    .select({ row: customer, key: by.key })
    .from(customer)
    .where(and(filters, by.after))
    .orderBy(...by.by)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: rows.map((r) => r.row),
    total: await countOf(db, q, customer, filters),
    ...sortedBy(q, rows),
  };
}
