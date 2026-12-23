import { and, eq, ne } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { documentAccess, principal } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// The permit book at /v1/me (decision PI13): what a crew carries in the cab,
// reached through the roster now, with no insurance money, as JSON and as
// one PDF.

const PASSWORD = "correct horse battery";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let safety: H;
let n = 0;

function send(h: H, method: string, path: string, body?: unknown) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as Rec;
}

const DAY_MS = 86_400_000;
const days = (k: number) => new Date(Date.now() + k * DAY_MS).toISOString().slice(0, 10);
const record = (body: Record<string, unknown>) =>
  ok(send(safety, "POST", "/v1/compliance/records", body), 201);

async function onePagePdf() {
  const d = await PDFDocument.create();
  d.addPage();
  return d.save();
}
async function upload(type: string) {
  const form = new FormData();
  form.set("metadata", JSON.stringify({ type }));
  form.append("page", new Blob([(await onePagePdf()) as Uint8Array<ArrayBuffer>]), `${type}.pdf`);
  return ok(t.app.request("/v1/documents", { method: "POST", headers: owner, body: form }), 201);
}

async function crew() {
  n += 1;
  const username = `pb-drv-${n}`;
  await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
  const [pr] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, username));
  const driver = await ok(
    send(owner, "POST", "/v1/drivers", { name: `Book Driver ${n}`, principalId: pr?.id }),
    201,
  );
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `PB-${n}` }), 201);
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driver.id] }));
  return { headers: (await accessTokenFor(t, username)).headers, driver, truck };
}

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "pb-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "pb-safety", password: PASSWORD, roles: ["safety"] });
  owner = (await accessTokenFor(t, "pb-owner")).headers;
  safety = (await accessTokenFor(t, "pb-safety")).headers;
});
afterAll(async () => {
  await t?.stop();
});

describe("permit book", () => {
  it("lists the cab's papers for the seated driver and the truck's device, and what is missing", async () => {
    const me = await crew();
    const other = await crew();
    const cab = await upload("registration");
    const coi = await upload("certificate_of_insurance");
    const cabCard = await record({
      kind: "filing",
      type: "irp_cab_card",
      truckId: me.truck.id,
      number: "IRP-1",
      expiresOn: days(200),
      documentIds: [cab.id],
    });
    // Another truck's card is not in this book.
    await record({ kind: "filing", type: "irp_cab_card", truckId: other.truck.id, expiresOn: days(200) });
    // Run out: not carried.
    await record({ kind: "filing", type: "ifta_license", validFrom: days(-400), expiresOn: days(-40) });
    const policy = await record({
      kind: "insurance",
      type: "auto_liability",
      number: "AL-9",
      premium: 12000,
      expiresOn: days(100),
      coverages: [{ type: "auto_liability", limit: 1_000_000 }],
      documentIds: [coi.id],
      carryInCab: true,
    });
    // Not marked for the cab.
    await record({ kind: "filing", type: "scac", carryInCab: false });

    const book = await ok(send(me.headers, "GET", "/v1/me/permit-book"));
    expect(book.truck).toMatchObject({ id: me.truck.id });
    const items = book.items as Rec[];
    expect(items.map((i) => i.id).sort()).toEqual([cabCard.id, policy.id].sort());
    expect(items.find((i) => i.id === cabCard.id)?.documents).toEqual([
      { id: cab.id, type: "registration", pages: 1 },
    ]);
    const text = JSON.stringify(book);
    expect(text).not.toMatch(/12000|1000000|premium|limit/);
    expect(book.missing).toEqual([
      expect.objectContaining({ type: "ifta_license", holder: expect.objectContaining({ kind: "company" }) }),
    ]);

    // The truck's device reads the same book.
    const device = await enrol(t, owner, { truckId: me.truck.id, name: "Cab tablet" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    const seen = await ok(send(headers, "GET", "/v1/me/permit-book"));
    expect((seen.items as Rec[]).map((i) => i.id).sort()).toEqual([cabCard.id, policy.id].sort());

    // It reads their pages too, with documents of its own switched off
    // (photos), and no page of a paper that is not in the book.
    const page = (id: string, n = 1, h = headers) =>
      send(h, "GET", `/v1/me/permit-book/documents/${id}/pages/${n}`);
    for (const id of [cab.id, coi.id]) {
      const res = await page(id);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/pdf");
    }
    expect((await send(headers, "GET", `/v1/documents/${cab.id}`)).status).toBe(403);
    const stranger = await upload("registration");
    for (const res of [await page(stranger.id), await page(cab.id, 2), await page(cab.id, 1, other.headers)])
      expect(res.status).toBe(404);
    const reads = await t.db
      .select()
      .from(documentAccess)
      .where(eq(documentAccess.principalId, device.device.id));
    expect(reads.map((r) => r.documentId).sort()).toEqual([cab.id, coi.id].sort());

    // An office principal with me:read has no book.
    const empty0 = await ok(send(owner, "GET", "/v1/me/permit-book"));
    expect(empty0.items).toEqual([]);

    // A renewal that starts later does not hide the card good today.
    await ok(
      send(safety, "POST", `/v1/compliance/records/${cabCard.id}/renew`, { expiresOn: days(565) }),
      201,
    );
    const renewedBook = await ok(send(me.headers, "GET", "/v1/me/permit-book"));
    expect((renewedBook.items as Rec[]).filter((i) => i.type === "irp_cab_card").map((i) => i.id)).toEqual([
      cabCard.id,
    ]);
    expect(renewedBook.missing).toHaveLength(1);

    // Unseated, the driver has an empty book.
    await ok(send(owner, "PUT", `/v1/trucks/${me.truck.id}/roster`, { driverIds: [] }));
    const empty = await ok(send(me.headers, "GET", "/v1/me/permit-book"));
    expect(empty.truck).toBeNull();
    expect((empty.items as Rec[]).map((i) => i.id)).toEqual([policy.id]);
    await ok(send(owner, "PUT", `/v1/trucks/${me.truck.id}/roster`, { driverIds: [me.driver.id] }));

    // The PDF: a cover page, then each document's pages; each page logged.
    const res = await send(me.headers, "GET", "/v1/me/permit-book/pdf");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    const pdf = await PDFDocument.load(new Uint8Array(await res.arrayBuffer()));
    expect(pdf.getPageCount()).toBe(3);
    const logged = await t.db
      .select()
      .from(documentAccess)
      .where(and(eq(documentAccess.via, "permit_book"), ne(documentAccess.principalId, device.device.id)));
    expect(logged.map((l) => l.documentId).sort()).toEqual([cab.id, coi.id].sort());
  });
});
