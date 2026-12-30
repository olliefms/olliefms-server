import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { LINK_KINDS, principal } from "../../src/db/schema/index.js";
import { NAMING, NAMING_KINDS } from "../../src/documents/about.js";
import { uuidv7 } from "../../src/ids.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// The list of documents as the office looks through it
// (docs/design/document-lists.md): filed or not, shared or not, sorted,
// searched, and what each is about by name.

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
// biome-ignore lint/suspicious/noExplicitAny: records of every kind
type Rec = Record<string, any> & { id: string };

let t: TestApp;
let storeDir: string;
let owner: H;
let dan: H;
let me: string;
let danPrincipal: string;
// Records by the kind that documents link to or are named by.
const made: Record<string, { id: string; parentId: string | null; name: string }> = {};

const send = (h: H, method: string, path: string, body?: unknown) =>
  t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as Rec;
}
const add = (path: string, body: unknown) => ok(send(owner, "POST", path, body), 201);
const upload = (metadata: unknown, filename = "scan.pdf", h = owner) => {
  const form = new FormData();
  form.set("metadata", JSON.stringify(metadata));
  form.append("page", new Blob([`%PDF-1.7\n${uuidv7()}\n`]), filename);
  return ok(t.app.request("/v1/documents", { method: "POST", headers: h, body: form }), 201);
};
const read = (id: string, h = owner) => ok(send(h, "GET", `/v1/documents/${id}`));
const list = (params: Record<string, string>, h = owner) =>
  ok(send(h, "GET", `/v1/documents?${new URLSearchParams({ limit: "200", total: "true", ...params })}`));
const titles = async (params: Record<string, string>, h = owner) => {
  const page = await list(params, h);
  expect(page.total).toBe(page.items.length);
  return page.items.map((d: Rec) => d.title);
};
const as = async (scopes: Scope[]) => (await accessTokenFor(t, "dl-owner", scopes)).headers;
// A row written straight to its table.
async function row(table: string, values: Record<string, unknown>): Promise<string> {
  const id = uuidv7();
  const cols = { id, ...values };
  await t.db.execute(
    sql`insert into ${sql.identifier(table)} (${sql.join(
      Object.keys(cols).map((c) => sql.identifier(c)),
      sql`, `,
    )}) values (${sql.join(
      Object.values(cols).map((v) => sql`${v}`),
      sql`, `,
    )})`,
  );
  return id;
}

beforeAll(async () => {
  storeDir = await mkdtemp(join(tmpdir(), "olliefms-doc-lists-"));
  t = await testApp({ DOCUMENT_STORE_PATH: storeDir });
  await createUser(t, { username: "dl-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "dl-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "dl-owner")).headers;
  const idOf = async (username: string) =>
    (await t.db.select().from(principal).where(eq(principal.username, username)))[0]?.id as string;
  me = await idOf("dl-owner");
  danPrincipal = await idOf("dl-driver");

  const place = await add("/v1/facilities", {
    name: "Acme DC",
    address: { line1: "1 Main St", city: "Macon", state: "GA" },
    lat: 33,
    lng: -83,
    timezone: "America/New_York",
  });
  const acme = await add("/v1/customers", { name: "Acme" });
  const driver = await add("/v1/drivers", { name: "Dan Reed", principalId: danPrincipal });
  dan = (await accessTokenFor(t, "dl-driver")).headers;
  const truck = await add("/v1/trucks", { unitNumber: "101" });
  const trailer = await add("/v1/trailers", { unitNumber: "T53", type: "dry_van" });
  const stop = (type: string, day: number) => ({
    type,
    facilityId: place.id,
    appointmentKind: "appointment",
    appointmentStart: `2026-11-${day}T08:00`,
  });
  const load = await add("/v1/loads", {
    loadNumber: "L-10507",
    customerId: acme.id,
    stops: [stop("pickup", 10), stop("delivery", 11)],
    rateItems: [{ type: "linehaul", amount: 900 }],
  });
  const trip = await add("/v1/trips", {
    tripNumber: "T-88",
    driverId: driver.id,
    stops: load.stops.map((s: Rec) => ({ loadStopId: s.id })),
  });
  const is = (kind: string, id: string, name: string, parentId: string | null = null) => {
    made[kind] = { id, parentId, name };
  };
  is("load", load.id, "L-10507");
  is("loadStop", load.stops[1].id, "L-10507, stop 2", load.id);
  is("trip", trip.id, "T-88");
  is("tripStop", trip.stops[0].id, "T-88, stop 1", trip.id);
  is("driver", driver.id, "Dan Reed");
  is("truck", truck.id, "101");
  is("trailer", trailer.id, "T53");
  is("customer", acme.id, "Acme");
  const by = { created_by: me };
  is(
    "expense",
    (
      await add("/v1/expenses", {
        category: "fuel",
        amount: 300,
        incurredOn: "2026-11-10",
        vendor: "Pilot",
        paidBy: "company",
        truckId: truck.id,
      })
    ).id,
    "fuel, Pilot, 2026-11-10",
  );
  const job = { category: "brakes", description: "New pads", ...by };
  is("maintenance", await row("maintenance_record", { ...job, truck_id: truck.id }), "101, New pads");
  is(
    "defect",
    await row("maintenance_defect", {
      category: "brakes",
      description: "Squeals",
      trailer_id: trailer.id,
      reported_by: me,
    }),
    "T53, Squeals",
  );
  is(
    "complianceRecord",
    (
      await add("/v1/compliance/records", {
        kind: "permit",
        type: "trip_permit",
        number: "77",
        truckId: truck.id,
      })
    ).id,
    "101, Trip permit, 77",
  );
  is(
    "scaleTicket",
    await row("scale_ticket", {
      truck_id: truck.id,
      driver_id: driver.id,
      weighed_at: sql`now()`,
      scale_kind: "public",
      scale_company: "CAT",
      ticket_number: "4711",
      gross_lbs: 70000,
      loaded: true,
      ...by,
    }),
    "101, ticket 4711, CAT",
  );
  is(
    "facilityTip",
    await row("facility_tip", {
      facility_id: place.id,
      source: "office",
      topic: "check_in",
      text: "Gate 3",
      basis_at: sql`now()`,
      ...by,
    }),
    "Acme DC, tip: check in",
    place.id,
  );
  const lease = await add("/v1/leases", { carrierId: acme.id, startsOn: "2026-11-01", number: "B-9" });
  is("lease", lease.id, "Acme, lease B-9");
});
afterAll(async () => {
  await t?.stop();
  if (storeDir) await rm(storeDir, { recursive: true, force: true });
});

describe("documents by the records that name them", () => {
  it("knows every column in the database that refers to a document", async () => {
    const { rows } = await t.db.execute<{ at: string }>(sql`
      select c.conrelid::regclass || '.' || a.attname as at from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
      where c.contype = 'f' and c.confrelid = 'document'::regclass`);
    const known = [
      ...NAMING.map((n) => `${n.table}.${n.column}`).filter((n) => !n.startsWith("(")),
      // The document's own parts.
      ...["document_link", "document_page", "document_audience", "document_access"].map(
        (n) => `${n}.document_id`,
      ),
    ];
    expect(rows.map((r) => r.at).sort()).toEqual(known.sort());
  });

  it("names what a document is linked to, of every kind", async () => {
    const links = LINK_KINDS.map((kind) => ({ kind, id: made[kind]?.id }));
    const doc = await upload({ type: "other", title: "Everything", links });
    const expected = LINK_KINDS.map((kind) => ({ kind, ...made[kind] }));
    expect(doc.about).toEqual(expected);
    const seen = await read(doc.id);
    expect(seen).toMatchObject({ about: expected, aboutHidden: 0, links });
    expect((await list({ linked: "true" })).items.map((d: Rec) => d.about)).toEqual([expected]);
    expect(await titles({ linked: "false" })).toEqual([]);

    // Only what the caller reads, another record's name inside a name included.
    const few = await read(doc.id, await as([SCOPE.blobsRead, SCOPE.maintenanceRead, SCOPE.tripsRead]));
    expect(few.about).toEqual([
      { kind: "trip", ...made.trip },
      { kind: "tripStop", ...made.tripStop },
      { kind: "maintenance", ...made.maintenance, name: "New pads" },
      { kind: "defect", ...made.defect, name: "Squeals" },
    ]);
    expect(few.aboutHidden).toBe(LINK_KINDS.length - 4);
  });

  it("counts a document that a record names without a link as filed, and says which", async () => {
    const driverId = made.driver?.id as string;
    const customerId = made.customer?.id as string;
    const by = { created_by: me };
    const vendor = await row("vendor", { name: "Bob's Tires", ...by });
    const account = await row("toll_account", { name: "PrePass", timezone: "America/Chicago", ...by });
    const factor = await row("factor", {
      name: "Quick Factor",
      remit_line1: "PO Box 1",
      remit_city: "Dallas",
      remit_state: "TX",
      remit_country: "US",
      advance_rate: 90,
      fee_percent: 3,
      reserve_percent: 7,
      ...by,
    });
    await t.db.execute(sql`update trip_stop ts set arrival_source = 'manual', departure_source = 'manual',
      actual_arrival = ls.appointment_start, actual_departure = ls.appointment_start
      from load_stop ls where ls.id = ts.load_stop_id`);
    const invoice = await add("/v1/invoices", { loadId: made.load?.id });

    const scan = async (title: string) => (await upload({ type: "other", title })).id;
    const ids: Record<string, string> = {};
    const name = async (key: string, write: (documentId: string) => Promise<unknown>) => {
      const id = await scan(key);
      expect(await titles({ linked: "false" })).toEqual([key]);
      await write(id);
      ids[key] = id;
      expect(await titles({ linked: "false" }), key).toEqual([]);
    };
    const about = async (key: string, h = owner) => (await read(ids[key] as string, h)).about;

    let recordId = "";
    await name("bill", async (document_id) => {
      const dated = { billed_on: "2026-11-01", due_on: "2026-12-01", total: 80 };
      recordId = await row("bill", { vendor_id: vendor, bill_number: "B7", document_id, ...dated, ...by });
    });
    const bill = { kind: "bill", id: recordId, parentId: vendor, name: "Bob's Tires, bill B7" };
    expect(await about("bill")).toEqual([bill]);
    await name("carrierStatement", async (document_id) => {
      const week = { period_end: "2026-11-14", net_pay: 0, opening_balance: 0, closing_balance: 0 };
      recordId = await row("carrier_statement", { customer_id: customerId, document_id, ...week, ...by });
    });
    expect(await about("carrierStatement")).toEqual([
      { kind: "carrierStatement", id: recordId, parentId: customerId, name: "Acme, statement 2026-11-14" },
    ]);
    await name("payment", async (document_id) => {
      const check = { method: "check", reference: "1042", received_on: "2026-11-20", amount: 5 };
      recordId = await row("payment", { customer_id: customerId, document_id, ...check, ...by });
    });
    expect(await about("payment")).toEqual([
      { kind: "payment", id: recordId, parentId: customerId, name: "Acme, payment 1042" },
    ]);
    await name("payAdjustment", async (document_id) => {
      const what = { kind: "other_deduction", amount: 5, occurred_on: "2026-11-02", note: "Lost card" };
      recordId = await row("pay_adjustment", { driver_id: driverId, document_id, ...what, ...by });
    });
    expect(await about("payAdjustment")).toEqual([
      {
        kind: "payAdjustment",
        id: recordId,
        parentId: driverId,
        name: "Dan Reed, other deduction, 2026-11-02",
      },
    ]);
    await name("safetyRecord", async (document_id) => {
      const what = { kind: "accident", occurred_on: "2026-11-03" };
      recordId = await row("driver_safety_record", { driver_id: driverId, document_id, ...what, ...by });
    });
    expect(await about("safetyRecord")).toEqual([
      { kind: "safetyRecord", id: recordId, parentId: driverId, name: "Dan Reed, accident, 2026-11-03" },
    ]);
    await name("tollImport", async (document_id) => {
      const counts = { total: 0, added: 0, known: 0, changed: 0, differs: 0, payments: 0 };
      const what = { account_id: account, statement_number: "S9", ...counts };
      recordId = await row("toll_import", { document_id, ...what, ...by });
    });
    expect(await about("tollImport")).toEqual([
      { kind: "tollImport", id: recordId, parentId: account, name: "PrePass, statement S9" },
    ]);
    const notice = (column: string) => (documentId: string) =>
      t.db.execute(sql`insert into factor_notice (customer_id, factor_id, updated_by, ${sql.identifier(column)})
        values (${customerId}, ${factor}, ${me}, ${documentId})
        on conflict (customer_id, factor_id) do update set ${sql.identifier(column)} = ${documentId}`);
    await name("notice", notice("document_id"));
    await name("release", notice("release_document_id"));
    const factoring = { kind: "factoringNotice", id: factor, parentId: customerId };
    expect(await about("notice")).toEqual([
      { ...factoring, name: "Acme, notice of assignment to Quick Factor" },
    ]);
    expect(await about("release")).toEqual([{ ...factoring, name: "Acme, release from Quick Factor" }]);
    await name("invoice", async (documentId) => {
      const rendition_id = await row("invoice_rendition", {
        invoice_id: invoice.id,
        version: 99,
        pdf: Buffer.from("x"),
        sha256: "x",
      });
      // Sent twice with it: still one invoice.
      for (const _ of [1, 2]) {
        const how = { method: "email", packaging: "combined", status: "queued" };
        const document_ids = sql`array[${documentId}]::uuid[]`;
        await row("invoice_delivery", { invoice_id: invoice.id, rendition_id, document_ids, ...how });
      }
    });
    expect(await about("invoice")).toEqual([
      { kind: "invoice", id: invoice.id, parentId: null, name: invoice.invoiceNumber },
    ]);
    const kinds = new Set<string>();
    for (const d of (await list({ linked: "true" })).items) for (const a of d.about) kinds.add(a.kind);
    expect([...kinds].sort()).toEqual([...LINK_KINDS, ...NAMING_KINDS].sort());

    // Someone who doesn't keep the books still learns that something uses it.
    const files = await as([SCOPE.blobsRead]);
    expect(await read(ids.bill as string, files)).toMatchObject({ about: [], aboutHidden: 1 });
    expect(await titles({ linked: "false" }, files)).toEqual([]);
    expect(await about("safetyRecord", await as([SCOPE.blobsRead, SCOPE.complianceRead]))).toMatchObject([
      { name: "accident, 2026-11-03" },
    ]);
    // A voided bill still has its paper.
    await t.db.execute(sql`update bill set voided_at = now(), voided_by = ${me}, void_reason = 'twice'`);
    expect(await titles({ linked: "false" })).toEqual([]);
  });

  it("finds what is shared, names who with, and takes the names back", async () => {
    const yard = await add("/v1/terminals", { name: "Macon yard", timezone: "America/New_York" });
    const audience = [
      { kind: "allDrivers", name: null },
      { kind: "driver", id: made.driver?.id, name: "Dan Reed" },
      { kind: "terminal", id: yard.id, name: "Macon yard" },
      { kind: "truck", id: made.truck?.id, name: "101" },
      { kind: "trailer", id: made.trailer?.id, name: "T53" },
    ];
    const doc = await upload({
      type: "manual",
      title: "Handbook",
      audience: audience.map(({ name: _, ...a }) => a),
    });
    expect(doc.audience).toEqual(audience);
    expect(await titles({ shared: "true" })).toEqual(["Handbook"]);
    expect(await titles({ shared: "false" })).not.toContain("Handbook");
    // An audience is no record it is about.
    expect(await titles({ shared: "true", linked: "false" })).toEqual(["Handbook"]);
    const shown = (await read(doc.id, await as([SCOPE.blobsRead, SCOPE.assetsRead]))).audience;
    expect(shown.map((a: Rec) => a.name)).toEqual([null, null, null, "101", "T53"]);

    const less = await ok(send(owner, "PATCH", `/v1/documents/${doc.id}`, { audience: audience.slice(1) }));
    expect(less.audience).toEqual(audience.slice(1));
    const { rows } = await t.db.execute<{ payload: Rec }>(
      sql`select payload from events where entity_id = ${doc.id} order by id desc limit 1`,
    );
    expect(JSON.stringify(rows[0]?.payload)).not.toContain("Macon yard");
    // Sent back as shown, nothing changes.
    const same = await ok(send(owner, "PATCH", `/v1/documents/${doc.id}`, { audience: less.audience }));
    expect(same.updatedAt).toBe(less.updatedAt);
    await ok(send(owner, "PATCH", `/v1/documents/${doc.id}`, { audience: [] }));
  });
});

describe("looking through documents", () => {
  it("searches titles, notes, tags and file names", async () => {
    await upload({ type: "other", title: "Zebra by title" });
    await upload({ type: "other", title: "N", notes: "about the ZEBRA crossing" });
    await upload({ type: "other", title: "G", tags: ["zebra", "x"] });
    await upload({ type: "other", title: "F" }, "Zebra_2026.pdf");
    expect(await titles({ q: "zebra" })).toEqual(["Zebra by title", "N", "G", "F"]);
    // Not wildcards, and never over two tags.
    expect(await titles({ q: "zebra_" })).toEqual(["F"]);
    expect(await titles({ q: "a x" })).toEqual([]);
    expect(await titles({ q: "zebra", linked: "true" })).toEqual([]);
    await expectPages(t.app, owner, "/v1/documents?q=zebra&linked=false");
  });

  it("sorts, blanks last", async () => {
    const make = (type: string, title: string | null, expiresOn: string | null) =>
      upload({ type, title, expiresOn, tags: ["sorted"] });
    await make("pod", "Permit 10", "2027-01-01");
    await make("bol", "permit 9", null);
    await make("registration", null, "2026-06-01");
    const by = (sort: string) => titles({ tag: "sorted", sort });
    expect(await by("title")).toEqual(["permit 9", "Permit 10", null]);
    expect(await by("-title")).toEqual(["Permit 10", "permit 9", null]);
    expect(await by("type")).toEqual(["permit 9", "Permit 10", null]);
    expect(await by("expiresOn")).toEqual([null, "Permit 10", "permit 9"]);
    expect(await by("-expiresOn")).toEqual(["Permit 10", null, "permit 9"]);
    expect(await by("createdAt")).toEqual(["Permit 10", "permit 9", null]);
    expect(await by("-createdAt")).toEqual([null, "permit 9", "Permit 10"]);
    expect((await list({ sort: "-title" })).sort).toBe("-title");
    expect(await list({})).not.toHaveProperty("sort");
  });

  it("says who uploaded it to the office, and to a driver only that they did", async () => {
    const [mine] = await t.db.select().from(principal).where(eq(principal.id, me));
    const doc = await upload({ type: "other", title: "Named", audience: [{ kind: "allDrivers" }] });
    expect(doc.uploadedByName).toBe(mine?.displayName);
    expect((await read(doc.id, dan)).uploadedByName).toBeNull();
    const trip = { kind: "trip", id: made.trip?.id };
    const his = await upload({ type: "bol", title: "His", links: [trip] }, "bol.pdf", dan);
    const [danRow] = await t.db.select().from(principal).where(eq(principal.id, danPrincipal));
    expect(his.uploadedByName).toBe(danRow?.displayName);
    // Told of his own trip.
    expect(his).toMatchObject({ about: [{ ...trip, name: "T-88" }], aboutHidden: 0 });
  });

  it("tells a driver nothing of records they don't see", async () => {
    const his = await upload(
      { type: "photo", title: "Bumper", links: [{ kind: "load", id: made.load?.id }] },
      "p.pdf",
      dan,
    );
    const set = sql`update driver_safety_record set document_id = ${his.id}`;
    await t.db.execute(set as SQL);
    const seen = await read(his.id, dan);
    expect(seen).toMatchObject({ about: [{ kind: "load", name: "L-10507" }], aboutHidden: 0 });
    expect((await read(his.id)).about.map((a: Rec) => a.kind)).toEqual(["load", "safetyRecord"]);
    for (const params of ["linked=true", "linked=false", "shared=true", "shared=false"]) {
      expect((await send(dan, "GET", `/v1/documents?${params}`)).status, params).toBe(403);
    }
  });

  it("neither finds nor sorts a tip's photo by words its reader is not shown", async () => {
    await t.db.execute(sql`update trip set dispatched_at = null where id = ${made.trip?.id}`);
    const tip = { kind: "facilityTip", id: made.facilityTip?.id };
    const photo = await upload(
      {
        type: "photo",
        title: "Aardvark",
        tags: ["aardvark"],
        links: [tip, { kind: "driver", id: made.driver?.id }],
      },
      "aardvark.pdf",
    );
    const seen = await read(photo.id, dan);
    expect(seen).toMatchObject({ title: null, uploadedBy: null, uploadedByName: null, links: [tip] });
    expect(seen).toMatchObject({ about: [], aboutHidden: 1 });
    expect(await titles({ q: "aardvark" }, dan)).toEqual([]);
    expect(await titles({ tag: "aardvark" }, dan)).toEqual([]);
    expect(await titles({ q: "aardvark" })).toEqual(["Aardvark"]);
    const sorted = (await list({ sort: "title" }, dan)).items;
    expect(sorted.at(-1)).toMatchObject({ id: photo.id, title: null });
    // Nor does the place in the order that a cursor holds.
    for (let n = 1; n < sorted.length; n++) {
      const { nextCursor } = await list({ sort: "title", limit: String(n) }, dan);
      expect(Buffer.from(nextCursor, "base64url").toString().toLowerCase()).not.toContain("aardvark");
    }
  });
});
