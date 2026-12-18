import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { document, principal } from "../../src/db/schema/index.js";
import { fsBlobStore } from "../../src/documents/blobStore.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Link = { kind: string; id: string };

// A page whose bytes are unique, so a purge of this document is observable.
const pageBytes = (label: string) => new TextEncoder().encode(`%PDF-1.7\n%invoice evidence ${label}\n`);

let t: TestApp;
let storeDir: string;
let owner: H;
let dispatcher: H;
let billing: H;
let customerId: string;
let pickup: string;
let delivery: string;
let n = 0;

beforeAll(async () => {
  storeDir = await mkdtemp(join(tmpdir(), "olliefms-invoice-evidence-"));
  t = await testApp({ DOCUMENT_STORE_PATH: storeDir });
  await createUser(t, { username: "inv-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "inv-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "inv-billing", password: PASSWORD, roles: ["billing"] });
  owner = (await accessTokenFor(t, "inv-owner")).headers;
  dispatcher = (await accessTokenFor(t, "inv-dispatcher")).headers;
  billing = (await accessTokenFor(t, "inv-billing")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Evidence Shipper" }), 201)).id;
  const place = async (name: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "Memphis", state: "TN" },
          lat: 35.1,
          lng: -90,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  pickup = await place("Evidence pickup");
  delivery = await place("Evidence delivery");
});

afterAll(async () => {
  await t?.stop();
  if (storeDir) await rm(storeDir, { recursive: true, force: true });
});

function send(h: H, method: string, path: string, body?: unknown) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function upload(h: H, metadata: unknown, bytes: Uint8Array) {
  const form = new FormData();
  form.set("metadata", JSON.stringify(metadata));
  form.append("page", new Blob([bytes as Uint8Array<ArrayBuffer>]), "scan.bin");
  return t.app.request("/v1/documents", { method: "POST", headers: h, body: form });
}

async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return r.status === 204 ? ({} as Rec) : ((await r.json()) as Rec);
}

// A delivered trip on a fresh load, with its own driver and truck.
async function deliveredLoad(driverId?: string) {
  n += 1;
  const crew =
    driverId ?? (await ok(send(owner, "POST", "/v1/drivers", { name: `Evidence D ${n}` }), 201)).id;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `EV-${n}` }), 201);
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [crew] }));
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: pickup, appointmentStart: "2026-12-01T08:00" },
        { type: "delivery", facilityId: delivery, appointmentStart: "2026-12-02T09:00" },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
  const trip = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId: crew,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
  for (const s of trip.stops as Rec[]) {
    await ok(
      send(dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, {
        actualArrival: new Date().toISOString(),
      }),
    );
    await ok(
      send(dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, {
        actualDeparture: new Date().toISOString(),
      }),
    );
  }
  return { trip, load, truck, driverId: crew };
}

async function issueInvoice(loadId: string) {
  const issued = await ok(send(owner, "POST", "/v1/invoices", { loadId }), 201);
  const load = await ok(send(owner, "GET", `/v1/loads/${loadId}`));
  expect(load.invoice).toMatchObject({ id: issued.id, status: "issued" });
  return issued;
}

// The office list of live documents linked straight to the load.
async function liveOnLoad(loadId: string): Promise<string[]> {
  const listed = await ok(send(owner, "GET", `/v1/documents?loadId=${loadId}&limit=200`));
  return (listed.items as Rec[]).map((item) => item.id);
}

// Run the product's purge over anything archived well before today. A document
// the API just archived is moved back in time first, which is what a later
// purge sees. Returns whether this document's row and bytes are still there.
async function purgeLater(docId: string, sha: string) {
  const [row] = await t.db
    .select({ archivedAt: document.archivedAt })
    .from(document)
    .where(eq(document.id, docId));
  if (row?.archivedAt) {
    await t.db
      .update(document)
      .set({ archivedAt: new Date("2020-06-01T00:00:00Z") })
      .where(eq(document.id, docId));
  }
  const done = await cli(t, ["document", "purge", "--archived-before", "2021-01-01", "--json"], {
    env: { DOCUMENT_STORE_PATH: storeDir },
  });
  expect(done.code, done.stderr).toBe(0);
  const kept = await t.db.select({ id: document.id }).from(document).where(eq(document.id, docId));
  const bytes = await fsBlobStore(storeDir).get(sha);
  return { kept: kept.length === 1, bytes: bytes !== null };
}

// What has to stay true for a file that supported a live invoice: it is still
// on that load's document list, it is not archived, the invoice is still
// issued, and a later purge has not deleted the row or the bytes.
async function expectEvidenceHeld(loadId: string, docId: string, sha: string) {
  const listed = await liveOnLoad(loadId);
  const docRes = await send(owner, "GET", `/v1/documents/${docId}`);
  const doc = docRes.status === 200 ? ((await docRes.json()) as Rec) : undefined;
  const page = await send(owner, "GET", `/v1/documents/${docId}/pages/1/content`);
  const load = await ok(send(owner, "GET", `/v1/loads/${loadId}`));
  const purged = await purgeLater(docId, sha);
  const invoice = load.invoice as { status?: string } | null;
  expect({
    readable: docRes.status,
    page: page.status,
    onLoad: listed.includes(docId),
    archived: doc?.archivedAt != null,
    invoice: invoice?.status ?? null,
    kept: purged.kept,
    bytes: purged.bytes,
  }).toEqual({
    readable: 200,
    page: 200,
    onLoad: true,
    archived: false,
    invoice: "issued",
    kept: true,
    bytes: true,
  });
}

async function driverSession(username: string, name: string) {
  await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
  const [row] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, username));
  if (!row) throw new Error(`no principal ${username}`);
  const driver = await ok(send(owner, "POST", "/v1/drivers", { name, principalId: row.id }), 201);
  const headers = (await accessTokenFor(t, username)).headers;
  return { driver, headers };
}

describe("invoice evidence survives link replacement", () => {
  it("keeps a non-invoiced document editable, so the guard is the live invoice", async () => {
    const { load } = await deliveredLoad();
    const bytes = pageBytes(`plain-${n}`);
    const doc = await ok(
      upload(dispatcher, { type: "bol", links: [{ kind: "load", id: load.id }] }, bytes),
      201,
    );
    const cleared = await ok(send(dispatcher, "PATCH", `/v1/documents/${doc.id}`, { links: [] }));
    expect(cleared.links).toEqual([]);
    expect((await send(dispatcher, "DELETE", `/v1/documents/${doc.id}`)).status).toBe(204);
    const archived = await ok(send(owner, "GET", `/v1/documents/${doc.id}`));
    expect(archived.archivedAt).not.toBeNull();
  });

  it("refuses to archive a document that backs a live invoice until its links change", async () => {
    const { load } = await deliveredLoad();
    const bytes = pageBytes(`direct-${n}`);
    const doc = await ok(upload(owner, { type: "pod", links: [{ kind: "load", id: load.id }] }, bytes), 201);
    await issueInvoice(load.id);
    const refused = await send(owner, "DELETE", `/v1/documents/${doc.id}`);
    expect(refused.status).toBe(409);
    const still = await ok(send(owner, "GET", `/v1/documents/${doc.id}`));
    expect(still.archivedAt).toBeNull();
    expect(await liveOnLoad(load.id)).toContain(doc.id);
  });

  it("a dispatcher who uploaded it cannot clear the links and then archive the file", async () => {
    const { load } = await deliveredLoad();
    const bytes = pageBytes(`dispatcher-${n}`);
    const doc = await ok(
      upload(
        dispatcher,
        { type: "bol", title: "BOL on the invoice", links: [{ kind: "load", id: load.id }] },
        bytes,
      ),
      201,
    );
    const sha = ((doc.pages as Rec[])[0] as Rec).sha256 as string;
    await issueInvoice(load.id);
    await send(dispatcher, "PATCH", `/v1/documents/${doc.id}`, { links: [] });
    await send(dispatcher, "DELETE", `/v1/documents/${doc.id}`);
    await expectEvidenceHeld(load.id, doc.id, sha);
  });

  it("a billing user who uploaded it cannot point the file at another load and then archive it", async () => {
    const { load } = await deliveredLoad();
    const other = await ok(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: [
          { type: "pickup", facilityId: pickup, appointmentStart: "2026-12-03T08:00" },
          { type: "delivery", facilityId: delivery, appointmentStart: "2026-12-04T09:00" },
        ],
        rateItems: [{ type: "linehaul", amount: 400 }],
      }),
      201,
    );
    const bytes = pageBytes(`billing-${n}`);
    const doc = await ok(
      upload(billing, { type: "pod", links: [{ kind: "load", id: load.id }] }, bytes),
      201,
    );
    const sha = ((doc.pages as Rec[])[0] as Rec).sha256 as string;
    await issueInvoice(load.id);
    await send(billing, "PATCH", `/v1/documents/${doc.id}`, {
      links: [{ kind: "load", id: other.id }],
    });
    await send(billing, "DELETE", `/v1/documents/${doc.id}`);
    await expectEvidenceHeld(load.id, doc.id, sha);
  });

  it("an owner cannot detach a file someone else uploaded and then archive it while the invoice stands", async () => {
    const { load } = await deliveredLoad();
    const bytes = pageBytes(`owner-${n}`);
    const doc = await ok(
      upload(dispatcher, { type: "pod", links: [{ kind: "load", id: load.id }] }, bytes),
      201,
    );
    const other = await ok(
      upload(
        dispatcher,
        { type: "bol", links: [{ kind: "load", id: load.id }] },
        pageBytes(`owner-other-${n}`),
      ),
      201,
    );
    const sha = ((doc.pages as Rec[])[0] as Rec).sha256 as string;
    await issueInvoice(load.id);
    await send(owner, "PATCH", `/v1/documents/${doc.id}`, { links: [] });
    await send(owner, "DELETE", `/v1/documents/${doc.id}`);
    // The document named in the request is the one that has to stay. Another
    // file on the same invoice is not a stand-in for it.
    const untouched = await ok(send(owner, "GET", `/v1/documents/${other.id}`));
    expect(untouched.archivedAt).toBeNull();
    expect((untouched.links as Link[]).some((link) => link.kind === "load" && link.id === load.id)).toBe(
      true,
    );
    await expectEvidenceHeld(load.id, doc.id, sha);
  });

  it("moving the file onto a stop of the same invoiced load does not make it archivable", async () => {
    const { load } = await deliveredLoad();
    const stopId = (load.stops as Rec[])[1]?.id as string;
    const bytes = pageBytes(`same-load-${n}`);
    const doc = await ok(upload(owner, { type: "bol", links: [{ kind: "load", id: load.id }] }, bytes), 201);
    const sha = ((doc.pages as Rec[])[0] as Rec).sha256 as string;
    await issueInvoice(load.id);
    await send(owner, "PATCH", `/v1/documents/${doc.id}`, { links: [{ kind: "loadStop", id: stopId }] });
    await send(owner, "DELETE", `/v1/documents/${doc.id}`);
    const after = await ok(send(owner, "GET", `/v1/documents/${doc.id}`));
    const links = after.links as Link[];
    expect(after.archivedAt).toBeNull();
    expect(
      links.some(
        (link) =>
          (link.kind === "load" && link.id === load.id) || (link.kind === "loadStop" && link.id === stopId),
      ),
    ).toBe(true);
    const loadNow = await ok(send(owner, "GET", `/v1/loads/${load.id}`));
    expect(loadNow.invoice).toMatchObject({ status: "issued" });
    const purged = await purgeLater(doc.id, sha);
    expect(purged).toEqual({ kept: true, bytes: true });
    const content = await send(owner, "GET", `/v1/documents/${doc.id}/pages/1/content`);
    expect(content.status).toBe(200);
  });

  it("a driver who uploaded it cannot point it at their own expense and then archive it", async () => {
    n += 1;
    const { driver, headers } = await driverSession(`inv-driver-${n}`, `Evidence driver ${n}`);
    const { load } = await deliveredLoad(driver.id);
    const bytes = pageBytes(`driver-expense-${n}`);
    const doc = await ok(
      upload(headers, { type: "pod", links: [{ kind: "load", id: load.id }] }, bytes),
      201,
    );
    const sha = ((doc.pages as Rec[])[0] as Rec).sha256 as string;
    await issueInvoice(load.id);
    const expense = await ok(
      send(headers, "POST", "/v1/expenses", { category: "parking", amount: 18, paidBy: "driver" }),
      201,
    );
    await send(headers, "PATCH", `/v1/documents/${doc.id}`, { links: [{ kind: "expense", id: expense.id }] });
    await send(headers, "DELETE", `/v1/documents/${doc.id}`);
    await expectEvidenceHeld(load.id, doc.id, sha);
  });

  it("a driver who uploaded it cannot point it at another of their trips and then archive it", async () => {
    n += 1;
    const { driver, headers } = await driverSession(`inv-driver-trip-${n}`, `Evidence relay ${n}`);
    const { load } = await deliveredLoad(driver.id);
    const bytes = pageBytes(`driver-trip-${n}`);
    const doc = await ok(
      upload(headers, { type: "bol", links: [{ kind: "load", id: load.id }] }, bytes),
      201,
    );
    const sha = ((doc.pages as Rec[])[0] as Rec).sha256 as string;
    await issueInvoice(load.id);
    // The first trip is delivered, so the driver can be dispatched on another.
    const other = await deliveredLoad(driver.id);
    await send(headers, "PATCH", `/v1/documents/${doc.id}`, { links: [{ kind: "trip", id: other.trip.id }] });
    await send(headers, "DELETE", `/v1/documents/${doc.id}`);
    await expectEvidenceHeld(load.id, doc.id, sha);
  });
});
