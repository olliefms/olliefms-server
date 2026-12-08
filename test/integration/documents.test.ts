import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events, principal } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

// Smallest files the sniffer takes for each kind.
const PDF = new TextEncoder().encode("%PDF-1.7\n%test page\n");
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
const TEXT = new TextEncoder().encode("just some text");

let t: TestApp;
let storeDir: string;
let owner: H;
let dispatcher: H;
let safety: H;
let driverUser: H;
let customerId: string;
let pickup: string;
let delivery: string;
let dan: Rec;
let n = 0;

beforeAll(async () => {
  storeDir = await mkdtemp(join(tmpdir(), "olliefms-docs-"));
  t = await testApp({ DOCUMENT_STORE_PATH: storeDir, DOCUMENT_MAX_MB: "1" });
  await createUser(t, { username: "doc-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "doc-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "doc-safety", password: PASSWORD, roles: ["safety"] });
  await createUser(t, { username: "doc-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "doc-owner")).headers;
  dispatcher = (await accessTokenFor(t, "doc-dispatcher")).headers;
  safety = (await accessTokenFor(t, "doc-safety")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Docs Shipper" }), 201)).id;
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
  pickup = await place("Docs pickup");
  delivery = await place("Docs delivery");
  const [driverPrincipal] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, "doc-driver"));
  dan = await ok(
    send(owner, "POST", "/v1/drivers", { name: "Dan Docs", principalId: driverPrincipal?.id }),
    201,
  );
  driverUser = (await accessTokenFor(t, "doc-driver")).headers;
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

function upload(h: H, metadata: unknown, pages: Array<Uint8Array | string>, extra: H = {}) {
  const form = new FormData();
  form.set("metadata", typeof metadata === "string" ? metadata : JSON.stringify(metadata));
  pages.forEach((p, i) => {
    if (typeof p === "string") form.append("page", p);
    else form.append("page", new Blob([p as Uint8Array<ArrayBuffer>]), `scan-${i + 1}.bin`);
  });
  return t.app.request("/v1/documents", { method: "POST", headers: { ...h, ...extra }, body: form });
}

async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return r.status === 204 ? ({} as Rec) : ((await r.json()) as Rec);
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

const idsOf = (r: Rec) => (r.items as Rec[]).map((i) => i.id);

// A dispatched trip carrying a fresh load, with `driverId` (or a new driver)
// seated in a fresh truck whose device is enrolled.
async function dispatchedTrip(driverId?: string) {
  n += 1;
  const crew = driverId ?? (await ok(send(owner, "POST", "/v1/drivers", { name: `Doc D ${n}` }), 201)).id;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `DOC-${n}` }), 201);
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
  const device = await enrol(t, owner, { truckId: truck.id, name: `Doc tablet ${n}` });
  const { headers } = await unlock(t.app, device.device.id, device.secret);
  return { trip, load, truck, device: headers, driverId: crew };
}

// Dan can be on one moving trip at a time: every test shares it.
let dansTrip: Awaited<ReturnType<typeof dispatchedTrip>> | undefined;
const danTrip = async () => {
  dansTrip ??= await dispatchedTrip(dan.id);
  return dansTrip;
};

describe("documents", () => {
  it("uploads a multi-page document, stores each file once, and serves pages with a fixed ETag", async () => {
    const { load } = await dispatchedTrip();
    const doc = await ok(
      upload(dispatcher, { type: "bol", title: "BOL 4471", links: [{ kind: "load", id: load.id }] }, [
        PDF,
        JPEG,
      ]),
      201,
    );
    expect(doc).toMatchObject({
      type: "bol",
      title: "BOL 4471",
      links: [{ kind: "load", id: load.id }],
      expired: false,
      archivedAt: null,
    });
    const pages = doc.pages as Rec[];
    expect(pages.map((p) => [p.number, p.mediaType, p.filename])).toEqual([
      [1, "application/pdf", "scan-1.bin"],
      [2, "image/jpeg", "scan-2.bin"],
    ]);
    // The same bytes again: a new document, the same stored file.
    const again = await ok(upload(dispatcher, { type: "pod" }, [PDF]), 201);
    expect((again.pages as Rec[])[0]?.sha256).toBe(pages[0]?.sha256);

    const res = await send(dispatcher, "GET", `/v1/documents/${doc.id}/pages/2/content`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("etag")).toBe(`"${pages[1]?.sha256}"`);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
    const cached = await t.app.request(`/v1/documents/${doc.id}/pages/2/content`, {
      headers: { ...dispatcher, "if-none-match": `"${pages[1]?.sha256}"` },
    });
    expect(cached.status).toBe(304);
    expect((await send(dispatcher, "GET", `/v1/documents/${doc.id}/pages/3/content`)).status).toBe(404);

    const byLoad = await ok(send(dispatcher, "GET", `/v1/documents?loadId=${load.id}`));
    expect(idsOf(byLoad)).toEqual([doc.id]);
    const byType = await ok(send(dispatcher, "GET", "/v1/documents?type=bol&limit=200"));
    expect(idsOf(byType)).toContain(doc.id);
    const byTitle = await ok(send(dispatcher, "GET", "/v1/documents?q=4471"));
    expect(idsOf(byTitle)).toEqual([doc.id]);

    const [created] = await t.db.select().from(events).where(eq(events.entityId, doc.id));
    expect(created).toMatchObject({ type: "document.created" });
  });

  it("refuses files that are not documents, empty pages, unknown links and oversize uploads", async () => {
    await refused(upload(dispatcher, { type: "bol" }, [TEXT]), 415, "unsupported-media-type");
    await refused(upload(dispatcher, { type: "bol" }, [new Uint8Array()]), 400, "validation");
    await refused(upload(dispatcher, { type: "bol" }, []), 400, "validation");
    await refused(upload(dispatcher, "{not json", [PDF]), 400, "validation");
    await refused(upload(dispatcher, { type: "napkin" }, [PDF]), 400, "validation");
    await refused(upload(dispatcher, { type: "bol" }, ["a string, not a file"]), 400, "validation");
    await refused(
      upload(
        dispatcher,
        { type: "bol", links: [{ kind: "load", id: "0190d5a0-0000-7000-8000-000000000000" }] },
        [PDF],
      ),
      422,
      "link-unavailable",
    );
    const big = new Uint8Array(1024 * 1024 + 10);
    big.set(PDF);
    await refused(upload(dispatcher, { type: "bol" }, [big]), 413, "payload-too-large");
  });

  it("keeps money documents from callers without rates:read", async () => {
    const rc = await ok(upload(dispatcher, { type: "rate_confirmation", title: "RC 9" }, [PDF]), 201);
    expect((await send(safety, "GET", `/v1/documents/${rc.id}`)).status).toBe(404);
    expect(idsOf(await ok(send(safety, "GET", "/v1/documents?limit=200")))).not.toContain(rc.id);
    await refused(upload(safety, { type: "rate_confirmation" }, [PDF]), 403, "forbidden");
    expect(idsOf(await ok(send(owner, "GET", "/v1/documents?limit=200")))).toContain(rc.id);
  });

  it("lets drivers and devices upload paper to their own trips and see what is theirs", async () => {
    const own = await danTrip();
    const other = await dispatchedTrip();
    const stopId = (own.trip.stops as Rec[])[1]?.id as string;
    const pod = await ok(
      upload(driverUser, { type: "pod", links: [{ kind: "tripStop", id: stopId }] }, [JPEG, PNG]),
      201,
    );
    expect(pod.uploadedBy).toEqual(expect.any(String));
    // Not someone else's trip, not an office type, and not without a link.
    await refused(
      upload(driverUser, { type: "pod", links: [{ kind: "trip", id: other.trip.id }] }, [JPEG]),
      403,
      "forbidden",
    );
    await refused(
      upload(driverUser, { type: "permit", links: [{ kind: "trip", id: own.trip.id }] }, [JPEG]),
      403,
      "forbidden",
    );
    await refused(upload(driverUser, { type: "pod" }, [JPEG]), 403, "forbidden");

    // The office's BOL on the driver's load is theirs to read; the rate con
    // on it, and a document on another trip, are not.
    const bol = await ok(
      upload(dispatcher, { type: "bol", links: [{ kind: "load", id: own.load.id }] }, [PDF]),
      201,
    );
    const rc = await ok(
      upload(dispatcher, { type: "rate_confirmation", links: [{ kind: "load", id: own.load.id }] }, [PDF]),
      201,
    );
    const elsewhere = await ok(
      upload(dispatcher, { type: "bol", links: [{ kind: "load", id: other.load.id }] }, [PDF]),
      201,
    );
    const mine = idsOf(await ok(send(driverUser, "GET", "/v1/documents?limit=200")));
    expect(mine).toEqual(expect.arrayContaining([pod.id, bol.id]));
    expect(mine).not.toContain(rc.id);
    expect(mine).not.toContain(elsewhere.id);
    expect((await send(driverUser, "GET", `/v1/documents/${elsewhere.id}`)).status).toBe(404);
    expect((await send(driverUser, "GET", `/v1/documents/${bol.id}/pages/1/content`)).status).toBe(200);

    // The truck's device sees the same, and its upload names the seated driver.
    const scale = await ok(
      upload(own.device, { type: "scale_ticket", links: [{ kind: "trip", id: own.trip.id }] }, [JPEG]),
      201,
    );
    expect(scale.onBehalfOf).toEqual([dan.id]);
    const deviceSees = idsOf(await ok(send(own.device, "GET", "/v1/documents?limit=200")));
    expect(deviceSees).toEqual(expect.arrayContaining([pod.id, bol.id, scale.id]));
    expect(deviceSees).not.toContain(rc.id);
  });

  it("changes only the fields named, and archives by rule", async () => {
    const own = await danTrip();
    const receipt = await ok(
      upload(driverUser, { type: "receipt", title: "Wipers", links: [{ kind: "trip", id: own.trip.id }] }, [
        JPEG,
      ]),
      201,
    );
    const changed = await ok(send(driverUser, "PATCH", `/v1/documents/${receipt.id}`, { notes: "2 blades" }));
    expect(changed).toMatchObject({ title: "Wipers", notes: "2 blades", type: "receipt" });
    // A driver can't turn its upload into an office type or move it off its trips.
    expect((await send(driverUser, "PATCH", `/v1/documents/${receipt.id}`, { type: "permit" })).status).toBe(
      404,
    );
    expect((await send(driverUser, "PATCH", `/v1/documents/${receipt.id}`, { links: [] })).status).toBe(404);
    const office = await ok(
      send(dispatcher, "PATCH", `/v1/documents/${receipt.id}`, {
        type: "parking_receipt",
        expiresOn: "2026-01-01",
        tags: ["Yard"],
      }),
    );
    expect(office).toMatchObject({ type: "parking_receipt", expired: true, tags: ["yard"] });
    const updated = await t.db.select().from(events).where(eq(events.entityId, receipt.id));
    expect(updated.find((e) => e.type === "document.updated" && e.actorKind)?.payload).toMatchObject({
      changed: ["notes"],
    });

    // The dispatcher (no blobs:delete) can't archive the driver's upload; the
    // driver, its uploader, can within a day.
    await refused(send(dispatcher, "DELETE", `/v1/documents/${receipt.id}`), 403, "forbidden");
    expect((await send(driverUser, "DELETE", `/v1/documents/${receipt.id}`)).status).toBe(204);
    expect((await send(driverUser, "DELETE", `/v1/documents/${receipt.id}`)).status).toBe(204);
    expect((await send(owner, "GET", `/v1/documents/${receipt.id}`)).status).toBe(200);
    expect(idsOf(await ok(send(owner, "GET", "/v1/documents?limit=200")))).not.toContain(receipt.id);
    expect(idsOf(await ok(send(owner, "GET", "/v1/documents?archived=true&limit=200")))).toContain(
      receipt.id,
    );
    await refused(
      send(owner, "PATCH", `/v1/documents/${receipt.id}`, { title: "x" }),
      409,
      "document-archived",
    );
  });

  it("serves a page through a short-lived signed link, and refuses a forged or expired one", async () => {
    const doc = await ok(upload(dispatcher, { type: "manual", title: "Driver handbook" }, [PDF]), 201);
    const link = await ok(send(dispatcher, "POST", `/v1/documents/${doc.id}/pages/1/link`));
    const url = new URL(link.url as string);
    expect(url.origin).toBe("http://localhost:3000");
    const res = await t.app.request(`${url.pathname}${url.search}`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF);
    // Another page, a changed expiry, or a changed signature.
    const other = url.pathname.replace(/\/1$/, "/2");
    expect((await t.app.request(`${other}${url.search}`)).status).toBe(403);
    const later = new URLSearchParams(url.search);
    later.set("exp", String(Number(later.get("exp")) + 60));
    expect((await t.app.request(`${url.pathname}?${later}`)).status).toBe(403);
    const past = Math.floor(Date.now() / 1000) - 10;
    expect((await t.app.request(`${url.pathname}?exp=${past}&sig=${"A".repeat(43)}`)).status).toBe(403);
  });
});
