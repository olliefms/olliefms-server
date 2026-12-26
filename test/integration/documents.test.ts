import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, isNotNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { blob, document, events, load as loadTable, principal } from "../../src/db/schema/index.js";
import { fsBlobStore, sha256Of } from "../../src/documents/blobStore.js";
import { lockBlob } from "../../src/documents/store.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { enrol, switchTabletsOn, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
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
  await switchTabletsOn(t.db);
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

  it("serves a page whose file name is not Latin-1", async () => {
    const form = new FormData();
    form.set("metadata", JSON.stringify({ type: "bol" }));
    form.append("page", new Blob([PDF as Uint8Array<ArrayBuffer>]), "John’s BOL 📄.pdf");
    const doc = await ok(
      t.app.request("/v1/documents", { method: "POST", headers: dispatcher, body: form }),
      201,
    );
    expect((doc.pages as Rec[])[0]?.filename).toBe("John’s BOL 📄.pdf");
    const res = await send(dispatcher, "GET", `/v1/documents/${doc.id}/pages/1/content`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(
      `inline; filename="John_s BOL _.pdf"; filename*=UTF-8''${encodeURIComponent("John’s BOL 📄.pdf").replace(/'/g, "%27")}`,
    );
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

  it("lets billing attach invoice backup", async () => {
    await createUser(t, { username: "doc-billing", password: PASSWORD, roles: ["billing"] });
    const billing = (await accessTokenFor(t, "doc-billing")).headers;
    const backup = await ok(upload(billing, { type: "invoice_backup", title: "Lumper detail" }, [PDF]), 201);
    expect((await send(billing, "GET", `/v1/documents/${backup.id}`)).status).toBe(200);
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
    // A refused upload stores no bytes.
    const refusedBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 7, 7, 7, n]);
    await refused(
      upload(driverUser, { type: "pod", links: [{ kind: "trip", id: other.trip.id }] }, [refusedBytes]),
      403,
      "forbidden",
    );
    expect(await fsBlobStore(storeDir).get(sha256Of(refusedBytes))).toBeNull();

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
    // Archived: gone for the driver, still there for the office.
    expect((await send(driverUser, "GET", `/v1/documents/${receipt.id}`)).status).toBe(404);
    expect((await send(owner, "GET", `/v1/documents/${receipt.id}`)).status).toBe(200);
    expect((await send(owner, "GET", `/v1/documents/${receipt.id}`)).status).toBe(200);
    expect(idsOf(await ok(send(owner, "GET", "/v1/documents?limit=200")))).not.toContain(receipt.id);
    expect(idsOf(await ok(send(owner, "GET", "/v1/documents?archived=true&limit=200")))).toContain(
      receipt.id,
    );
    expect(idsOf(await ok(send(driverUser, "GET", "/v1/documents?archived=true&limit=200")))).toEqual([]);
    const { device } = await danTrip();
    expect(idsOf(await ok(send(device, "GET", "/v1/documents?archived=true&limit=200")))).toEqual([]);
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
    const page2 = url.pathname.replace(/\/1$/, "/2");
    expect((await t.app.request(`${page2}${url.search}`)).status).toBe(403);
    const later = new URLSearchParams(url.search);
    later.set("exp", String(Number(later.get("exp")) + 60));
    expect((await t.app.request(`${url.pathname}?${later}`)).status).toBe(403);
    const past = Math.floor(Date.now() / 1000) - 10;
    const by = url.searchParams.get("by");
    expect((await t.app.request(`${url.pathname}?exp=${past}&by=${by}&sig=${"A".repeat(43)}`)).status).toBe(
      403,
    );
    // A link credited to someone else is not genuine either.
    const other = new URLSearchParams(url.search);
    other.set("by", "0190d5a0-0000-7000-8000-000000000000");
    expect((await t.app.request(`${url.pathname}?${other}`)).status).toBe(403);
  });
});

describe("driver resources", () => {
  it("follows the roster: truck, trailer, terminal, driver and all-driver audiences", async () => {
    const terminal = await ok(
      send(owner, "POST", "/v1/terminals", { name: "Docs yard", timezone: "America/Chicago" }),
      201,
    );
    const [principalRow] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, "doc-driver"));
    expect(principalRow).toBeDefined();
    await ok(send(owner, "PATCH", `/v1/drivers/${dan.id}`, { terminalId: terminal.id }));
    const own = await danTrip();
    const otherTruck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `DOC-R-${n}` }), 201);
    const trailer = await ok(
      send(owner, "POST", "/v1/trailers", { unitNumber: `DOC-T-${n}`, type: "dry_van" }),
      201,
    );
    const resource = (title: string, audience: unknown[]) =>
      ok(upload(dispatcher, { type: "manual", title, audience }, [PDF]), 201);
    const everyone = await resource("Handbook", [{ kind: "allDrivers" }]);
    const forDan = await resource("Dan's sheet", [{ kind: "driver", id: dan.id }]);
    const forYard = await resource("Yard rules", [{ kind: "terminal", id: terminal.id }]);
    const forTruck = await resource("Truck permit", [{ kind: "truck", id: own.truck.id }]);
    const forOtherTruck = await resource("Other permit", [{ kind: "truck", id: otherTruck.id }]);
    const forTrailer = await resource("Trailer registration", [{ kind: "trailer", id: trailer.id }]);
    const mine = async (h: H) => idsOf(await ok(send(h, "GET", "/v1/documents?type=manual&limit=200")));

    expect(await mine(driverUser)).toEqual(
      expect.arrayContaining([everyone.id, forDan.id, forYard.id, forTruck.id]),
    );
    expect(await mine(driverUser)).not.toContain(forOtherTruck.id);
    expect(await mine(driverUser)).not.toContain(forTrailer.id);
    // The device sees what its seated driver sees.
    expect(await mine(own.device)).toEqual(
      expect.arrayContaining([everyone.id, forDan.id, forYard.id, forTruck.id]),
    );

    // Hooking the trailer to Dan's truck shows its registration; access ends
    // the moment it is dropped.
    await ok(send(owner, "PUT", `/v1/trucks/${own.truck.id}/trailers`, { trailerIds: [trailer.id] }));
    expect(await mine(driverUser)).toContain(forTrailer.id);
    await ok(send(owner, "PUT", `/v1/trucks/${own.truck.id}/trailers`, { trailerIds: [] }));
    expect(await mine(driverUser)).not.toContain(forTrailer.id);

    // Only blobs:write sets an audience.
    await refused(
      upload(
        driverUser,
        { type: "pod", links: [{ kind: "trip", id: own.trip.id }], audience: [{ kind: "allDrivers" }] },
        [JPEG],
      ),
      403,
      "forbidden",
    );
    await refused(
      upload(dispatcher, { type: "manual", audience: [{ kind: "allDrivers", id: dan.id }] }, [PDF]),
      400,
      "validation",
    );
    await refused(
      upload(
        dispatcher,
        { type: "manual", audience: [{ kind: "truck", id: "0190d5a0-0000-7000-8000-000000000000" }] },
        [PDF],
      ),
      422,
      "audience-unavailable",
    );
    // An expired resource stays, marked.
    const expired = await ok(
      send(dispatcher, "PATCH", `/v1/documents/${forTruck.id}`, { expiresOn: "2020-01-01" }),
    );
    expect(expired.expired).toBe(true);
    expect(await mine(driverUser)).toContain(forTruck.id);
    // Taking the truck's audience away takes it from the driver.
    await ok(send(dispatcher, "PATCH", `/v1/documents/${forTruck.id}`, { audience: [] }));
    expect(await mine(driverUser)).not.toContain(forTruck.id);
  });

  it("ends a tablet's links when documents are switched off for it", async () => {
    const { trip, truck, device: headers } = await dispatchedTrip();
    const doc = await ok(
      upload(headers, { type: "bol", links: [{ kind: "trip", id: trip.id }] }, [PDF]),
      201,
    );
    const link = await ok(send(headers, "POST", `/v1/documents/${doc.id}/pages/1/link`));
    const url = new URL(link.url as string);
    const open = () => t.app.request(`${url.pathname}${url.search}`);
    expect((await open()).status).toBe(200);
    await ok(send(owner, "PATCH", `/v1/trucks/${truck.id}/tablet-settings`, { photos: false }));
    expect((await open()).status).toBe(403);
  });

  it("logs who opened which page, through a bearer or a signed link", async () => {
    const doc = await ok(
      upload(dispatcher, { type: "policy", title: "Fuel policy", audience: [{ kind: "allDrivers" }] }, [
        PDF,
        PNG,
      ]),
      201,
    );
    expect((await send(driverUser, "GET", `/v1/documents/${doc.id}/pages/2/content`)).status).toBe(200);
    const link = await ok(send(driverUser, "POST", `/v1/documents/${doc.id}/pages/1/link`));
    const url = new URL(link.url as string);
    expect((await t.app.request(`${url.pathname}${url.search}`)).status).toBe(200);
    const log = await ok(send(owner, "GET", `/v1/documents/${doc.id}/accesses`));
    const [driverPrincipal] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, "doc-driver"));
    expect((log.items as Rec[]).map((a) => [a.page, a.via, a.principalId])).toEqual([
      [1, "link", driverPrincipal?.id],
      [2, "bearer", driverPrincipal?.id],
    ]);
    // Drivers don't read the log.
    expect((await send(driverUser, "GET", `/v1/documents/${doc.id}/accesses`)).status).toBe(403);
  });
});

describe("documents required before an invoice", () => {
  let backingId = "";
  const deliver = async (trip: Rec) => {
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
  };

  it("refuses an invoice until the customer's documents are on the load, or a reason waives them", async () => {
    // The fleet default reaches customers created after it.
    expect(await ok(send(owner, "GET", "/v1/settings/required-documents"))).toEqual({
      requiredDocuments: [],
      podFromBol: false,
    });
    await ok(
      send(owner, "PUT", "/v1/settings/required-documents", {
        requiredDocuments: ["pod", "bol", "pod"],
        podFromBol: false,
      }),
    );
    const strict = await ok(send(owner, "POST", "/v1/customers", { name: "Strict Shipper" }), 201);
    expect(strict).toMatchObject({ requiredDocuments: ["pod", "bol"], podFromBol: false });
    const old = await ok(send(owner, "GET", `/v1/customers/${customerId}`));
    expect(old.requiredDocuments).toEqual([]);
    await refused(
      send(owner, "PUT", "/v1/settings/required-documents", {
        requiredDocuments: ["other"],
        podFromBol: false,
      }),
      400,
      "validation",
    );
    await ok(
      send(owner, "PUT", "/v1/settings/required-documents", { requiredDocuments: [], podFromBol: false }),
    );

    const trip = await dispatchedTrip();
    await ok(send(owner, "PATCH", `/v1/loads/${trip.load.id}`, { customerId: strict.id }));
    await deliver(trip.trip);
    const issue = (body: Record<string, unknown> = {}) =>
      send(owner, "POST", "/v1/invoices", { loadId: trip.load.id, ...body });
    const first = await issue();
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({
      type: `${PROBLEM}documents-missing`,
      missing: ["pod", "bol"],
    });

    // A BOL on the trip stop counts; a BOL standing in for the POD only with podFromBol.
    const stopId = (trip.trip.stops as Rec[])[0]?.id as string;
    await ok(upload(dispatcher, { type: "bol", links: [{ kind: "tripStop", id: stopId }] }, [PDF]), 201);
    const second = await issue();
    expect(await second.json()).toMatchObject({ missing: ["pod"] });
    await ok(send(owner, "PATCH", `/v1/customers/${strict.id}`, { podFromBol: true }));
    const issued = await ok(issue({ invoiceNumber: `DOCS-${n}` }), 201);
    expect(issued.documentsWaived).toBeNull();

    // An archived document no longer counts, and one backing the live invoice can't be archived.
    const docs = await ok(send(owner, "GET", `/v1/documents?tripStopId=${stopId}`));
    const bolId = (docs.items as Rec[])[0]?.id as string;
    await refused(send(owner, "DELETE", `/v1/documents/${bolId}`), 409, "document-in-use");
    backingId = bolId;
  });

  it("issues with a waiver and records why", async () => {
    const strict = await ok(
      send(owner, "POST", "/v1/customers", { name: `Waived Shipper ${n}`, requiredDocuments: ["pod"] }),
      201,
    );
    const trip = await dispatchedTrip();
    await ok(send(owner, "PATCH", `/v1/loads/${trip.load.id}`, { customerId: strict.id }));
    await deliver(trip.trip);
    await refused(
      send(owner, "POST", "/v1/invoices", { loadId: trip.load.id, waiveDocuments: { reason: "" } }),
      400,
      "validation",
    );
    const issued = await ok(
      send(owner, "POST", "/v1/invoices", {
        loadId: trip.load.id,
        waiveDocuments: { reason: "Customer emailed: bill it" },
      }),
      201,
    );
    expect(issued.documentsWaived).toEqual({ reason: "Customer emailed: bill it" });
    const [created] = await t.db.select().from(events).where(eq(events.entityId, issued.id));
    expect(created?.payload).toMatchObject({
      documentsWaived: { reason: "Customer emailed: bill it", missing: ["pod"] },
    });
  });

  it("purges old archived documents for good, never one backing a live invoice", async () => {
    expect(backingId).not.toBe("");
    const unique = new TextEncoder().encode(`%PDF-1.7\n%purge me ${Date.now()}\n`);
    const old = await ok(upload(owner, { type: "other", title: "Old scan" }, [unique]), 201);
    expect((await send(owner, "DELETE", `/v1/documents/${old.id}`)).status).toBe(204);
    const longAgo = new Date("2020-01-01T00:00:00Z");
    await t.db.update(document).set({ archivedAt: longAgo }).where(eq(document.id, old.id));
    // Forced past the API's refusal, to prove purge keeps it anyway.
    const [ownerRow] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, "doc-owner"));
    await t.db
      .update(document)
      .set({ archivedAt: longAgo, archivedBy: ownerRow?.id ?? null })
      .where(eq(document.id, backingId));
    const cutoff = "2021-01-01";

    // An orphan: bytes in the store no row names, two days old; and a fresh one, kept.
    const store = fsBlobStore(storeDir);
    const orphan = new TextEncoder().encode(`%PDF-1.7\n%orphan ${Date.now()}\n`);
    const fresh = new TextEncoder().encode(`%PDF-1.7\n%fresh orphan ${Date.now()}\n`);
    await store.put(sha256Of(orphan), orphan);
    await store.put(sha256Of(fresh), fresh);
    const sha = sha256Of(orphan);
    const twoDaysAgo = new Date(Date.now() - 48 * 3600_000);
    await utimes(join(storeDir, sha.slice(0, 2), sha.slice(2, 4), sha), twoDaysAgo, twoDaysAgo);
    const env = { DOCUMENT_STORE_PATH: storeDir };
    const args = ["document", "purge", "--archived-before", cutoff, "--json"];

    const dry = await cli(t, [...args, "--dry-run"], { env });
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.json()).toMatchObject({ dryRun: true, documents: 1, kept: 1, files: 1, orphans: 1 });
    expect(await t.db.select().from(document).where(eq(document.id, old.id))).toHaveLength(1);

    const done = await cli(t, args, { env });
    expect(done.code, done.stderr).toBe(0);
    expect(done.json()).toMatchObject({ documents: 1, kept: 1, files: 1, orphans: 1, filesFailed: 0 });
    expect(await t.db.select().from(document).where(eq(document.id, old.id))).toHaveLength(0);
    expect(await t.db.select().from(document).where(eq(document.id, backingId))).toHaveLength(1);
    expect(await store.get(sha256Of(unique))).toBeNull();
    expect(await store.get(sha)).toBeNull();
    expect(await store.get(sha256Of(fresh))).not.toBeNull();
    expect(await readdir(storeDir)).not.toHaveLength(0);
  });

  describe("a purge and an upload of the same bytes", () => {
    const pathOf = (sha: string) => join(storeDir, sha.slice(0, 2), sha.slice(2, 4), sha);
    const twoDaysAgo = () => new Date(Date.now() - 48 * 3600_000);
    // Until some transaction waits on an advisory lock.
    async function blocked() {
      for (let i = 0; i < 200; i++) {
        const rows = await t.db.execute(
          sql`select 1 from pg_locks where locktype = 'advisory' and not granted limit 1`,
        );
        if (rows.rows.length) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("nothing waited on the lock");
    }

    it("a purge keeps an old orphan whose upload commits while it checks", async () => {
      const bytes = new TextEncoder().encode(`%PDF-1.7\n%purge race keep ${Date.now()}\n`);
      const sha = sha256Of(bytes);
      await fsBlobStore(storeDir).put(sha, bytes);
      await utimes(pathOf(sha), twoDaysAgo(), twoDaysAgo());
      let release = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      let locked = () => {};
      const lockTaken = new Promise<void>((r) => {
        locked = r;
      });
      // An upload's transaction, between its lock and its commit.
      const upload = t.db.transaction(async (tx) => {
        await lockBlob(tx, sha, true);
        await tx.insert(blob).values({ sha256: sha, size: bytes.byteLength, mediaType: "application/pdf" });
        locked();
        await held;
      });
      await lockTaken;
      const env = { DOCUMENT_STORE_PATH: storeDir };
      const purge = cli(t, ["document", "purge", "--archived-before", "2000-01-01", "--json"], { env });
      await blocked();
      release();
      await upload;
      const done = await purge;
      expect(done.code, done.stderr).toBe(0);
      expect(await fsBlobStore(storeDir).get(sha)).not.toBeNull();
    });

    it("an upload writes again bytes a purge deleted before its rows committed", async () => {
      const bytes = new TextEncoder().encode(`%PDF-1.7\n%purge race rewrite ${Date.now()}\n`);
      const sha = sha256Of(bytes);
      // Already stored, so the upload's first write does nothing.
      await fsBlobStore(storeDir).put(sha, bytes);
      let release = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      let locked = () => {};
      const lockTaken = new Promise<void>((r) => {
        locked = r;
      });
      // A purge's transaction: the file's lock, then the delete.
      const purge = t.db.transaction(async (tx) => {
        await lockBlob(tx, sha, false);
        locked();
        await held;
        await rm(pathOf(sha));
      });
      await lockTaken;
      const res = upload(owner, { type: "other", title: "Raced" }, [bytes]);
      await blocked();
      release();
      await purge;
      await ok(res, 201);
      expect(await fsBlobStore(storeDir).get(sha)).not.toBeNull();
    });
  });

  it("counts a document on a whole trip only when the trip carries no other load", async () => {
    const strict = await ok(
      send(owner, "POST", "/v1/customers", { name: `Two-load Shipper ${n}`, requiredDocuments: ["pod"] }),
      201,
    );
    const loadFor = async () =>
      ok(
        send(owner, "POST", "/v1/loads", {
          customerId: strict.id,
          stops: [
            { type: "pickup", facilityId: pickup, appointmentStart: "2026-12-01T08:00" },
            { type: "delivery", facilityId: delivery, appointmentStart: "2026-12-02T09:00" },
          ],
          rateItems: [{ type: "linehaul", amount: 500 }],
        }),
        201,
      );
    const a = await loadFor();
    const b = await loadFor();
    n += 1;
    const crew = (await ok(send(owner, "POST", "/v1/drivers", { name: `Two-load D ${n}` }), 201)).id;
    const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `TWO-${n}` }), 201);
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [crew] }));
    const [aPick, aDrop] = a.stops as Rec[];
    const [bPick, bDrop] = b.stops as Rec[];
    let trip = await ok(
      send(dispatcher, "POST", "/v1/trips", {
        truckId: truck.id,
        driverId: crew,
        stops: [aPick, bPick, aDrop, bDrop].map((s) => ({ loadStopId: s?.id })),
      }),
      201,
    );
    trip = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    await deliver(trip);
    await ok(upload(dispatcher, { type: "pod", links: [{ kind: "trip", id: trip.id }] }, [PNG]), 201);
    const first = await send(owner, "POST", "/v1/invoices", { loadId: a.id });
    expect(await first.json()).toMatchObject({ type: `${PROBLEM}documents-missing`, missing: ["pod"] });
    // Linked to load A's delivery stop, it counts for A and not for B.
    await ok(upload(dispatcher, { type: "pod", links: [{ kind: "loadStop", id: aDrop?.id }] }, [PNG]), 201);
    await ok(send(owner, "POST", "/v1/invoices", { loadId: a.id }), 201);
    await refused(send(owner, "POST", "/v1/invoices", { loadId: b.id }), 409, "documents-missing");
  });

  describe("papers behind a live invoice", () => {
    // An invoiced load with a BOL on its first stop, and a trip that carried it.
    async function invoiced() {
      const made = await dispatchedTrip();
      await deliver(made.trip);
      const stopId = (made.trip.stops as Rec[])[0]?.id as string;
      const bol = await ok(
        upload(dispatcher, { type: "bol", links: [{ kind: "tripStop", id: stopId }] }, [PDF]),
        201,
      );
      const issued = await ok(send(owner, "POST", "/v1/invoices", { loadId: made.load.id }), 201);
      return { ...made, bol, issued };
    }
    const relink = (h: H, id: string, links: unknown) => send(h, "PATCH", `/v1/documents/${id}`, { links });

    it("can't be linked away from the invoiced load, then archived", async () => {
      const { bol, load, trip, issued } = await invoiced();
      const other = await dispatchedTrip();
      for (const links of [
        [],
        [{ kind: "load", id: other.load.id }],
        [{ kind: "trip", id: other.trip.id }],
      ]) {
        await refused(relink(dispatcher, bol.id, links), 409, "document-in-use");
        await refused(relink(owner, bol.id, links), 409, "document-in-use");
      }
      expect((await ok(send(owner, "GET", `/v1/documents/${bol.id}`))).links).toEqual(bol.links);
      // Other changes, another place on the same load, and more links are fine.
      await ok(send(owner, "PATCH", `/v1/documents/${bol.id}`, { title: "Signed BOL" }));
      await ok(relink(owner, bol.id, [{ kind: "load", id: load.id }]));
      await ok(
        relink(owner, bol.id, [
          { kind: "trip", id: trip.id },
          { kind: "load", id: other.load.id },
        ]),
      );
      await refused(send(owner, "DELETE", `/v1/documents/${bol.id}`), 409, "document-in-use");
      // Voiding the invoice frees it.
      await ok(send(owner, "POST", `/v1/invoices/${issued.id}/void`, { reason: "Wrong rate" }));
      await ok(relink(owner, bol.id, []));
      expect((await send(owner, "DELETE", `/v1/documents/${bol.id}`)).status).toBe(204);
    });

    it("can't leave with the scale ticket they are on", async () => {
      const { trip } = await invoiced();
      const photo = await ok(upload(owner, { type: "scale_ticket" }, [PNG]), 201);
      const ticket = await ok(
        send(owner, "POST", "/v1/scale-tickets", {
          truckId: trip.truckId,
          tripId: trip.id,
          weighedAt: new Date().toISOString(),
          grossLbs: 70_000,
          documentIds: [photo.id],
        }),
        201,
      );
      const patch = (body: unknown) => send(owner, "PATCH", `/v1/scale-tickets/${ticket.id}`, body);
      await refused(send(owner, "DELETE", `/v1/documents/${photo.id}`), 409, "document-in-use");
      await refused(patch({ documentIds: [] }), 409, "document-in-use");
      await refused(patch({ tripId: null }), 409, "document-in-use");
      await ok(patch({ grossLbs: 71_000 }));
    });

    // A trip never dispatched that planned these stops, then was cancelled.
    async function plannedAndCancelled(stops: Rec[]) {
      n += 1;
      const planned = await ok(
        send(dispatcher, "POST", "/v1/trips", { stops: stops.map((s) => ({ loadStopId: s.id })) }),
        201,
      );
      await ok(
        send(dispatcher, "PUT", `/v1/trips/${planned.id}/cancellation`, { reason: "no_driver_available" }),
      );
      return planned;
    }

    it("can't move to a cancelled trip of the load, or go with a trip or stop removed", async () => {
      const made = await dispatchedTrip();
      const old = made.trip;
      await ok(
        send(dispatcher, "PUT", `/v1/trips/${old.id}/cancellation`, { reason: "no_driver_available" }),
      );
      const planned = await plannedAndCancelled(made.load.stops as Rec[]);
      const note = await ok(
        upload(dispatcher, { type: "other", links: [{ kind: "trip", id: planned.id }] }, [PDF]),
        201,
      );
      const bol = await ok(
        upload(dispatcher, { type: "bol", links: [{ kind: "load", id: made.load.id }] }, [PDF]),
        201,
      );
      const run = await ok(
        send(dispatcher, "POST", "/v1/trips", {
          truckId: made.truck.id,
          driverId: made.driverId,
          stops: (made.load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
        }),
        201,
      );
      await deliver(await ok(send(dispatcher, "PUT", `/v1/trips/${run.id}/dispatch`)));
      await ok(send(owner, "POST", "/v1/invoices", { loadId: made.load.id }), 201);
      await refused(relink(owner, bol.id, [{ kind: "trip", id: planned.id }]), 409, "document-in-use");
      await refused(send(owner, "DELETE", `/v1/trips/${planned.id}`), 409, "document-in-use");
      // On the load as well, it stays when the trip goes.
      await ok(
        relink(owner, note.id, [
          { kind: "trip", id: planned.id },
          { kind: "load", id: made.load.id },
        ]),
      );
      expect((await send(owner, "DELETE", `/v1/trips/${planned.id}`)).status).toBe(204);
      expect((await ok(send(owner, "GET", `/v1/documents/${note.id}`))).links).toHaveLength(1);
    });

    it("can't move to a voided scale ticket, and an archived photo holds no ticket back", async () => {
      const { trip, truck, bol } = await invoiced();
      const ticketOn = (body: Record<string, unknown>) =>
        ok(
          send(owner, "POST", "/v1/scale-tickets", {
            truckId: truck.id,
            weighedAt: new Date().toISOString(),
            grossLbs: 70_000,
            ...body,
          }),
          201,
        );
      const voided = await ticketOn({ tripId: trip.id });
      await ok(send(owner, "POST", `/v1/scale-tickets/${voided.id}/void`, { reason: "Wrong truck" }));
      await refused(relink(owner, bol.id, [{ kind: "scaleTicket", id: voided.id }]), 409, "document-in-use");
      const photo = await ok(upload(owner, { type: "scale_ticket" }, [PNG]), 201);
      const ticket = await ticketOn({ tripId: null, documentIds: [photo.id] });
      expect((await send(owner, "DELETE", `/v1/documents/${photo.id}`)).status).toBe(204);
      const patch = (body: unknown) => send(owner, "PATCH", `/v1/scale-tickets/${ticket.id}`, body);
      await ok(patch({ tripId: trip.id }));
      await ok(patch({ tripId: null }));
    });

    it("keeps the type of the only document a customer requires", async () => {
      const made = await dispatchedTrip();
      const strict = await ok(
        send(owner, "POST", "/v1/customers", { name: `Strict ${n}`, requiredDocuments: ["pod"] }),
        201,
      );
      await ok(send(owner, "PATCH", `/v1/loads/${made.load.id}`, { customerId: strict.id }));
      await deliver(made.trip);
      const pod = () =>
        ok(upload(dispatcher, { type: "pod", links: [{ kind: "load", id: made.load.id }] }, [PNG]), 201);
      const first = await pod();
      await ok(send(owner, "POST", "/v1/invoices", { loadId: made.load.id }), 201);
      const retype = () => send(owner, "PATCH", `/v1/documents/${first.id}`, { type: "other" });
      await refused(retype(), 409, "document-in-use");
      await pod();
      await ok(retype());
    });

    it("keeps a required paper counting when its ticket is voided or a load joins the trip", async () => {
      const made = await dispatchedTrip();
      const strict = await ok(
        send(owner, "POST", "/v1/customers", {
          name: `Both ${n}`,
          requiredDocuments: ["pod", "scale_ticket"],
        }),
        201,
      );
      await ok(send(owner, "PATCH", `/v1/loads/${made.load.id}`, { customerId: strict.id }));
      const stops = made.trip.stops as Rec[];
      const withFuel = await ok(
        send(dispatcher, "PATCH", `/v1/trips/${made.trip.id}`, {
          stops: [...stops.map((s) => ({ id: s.id })), { kind: "fuel", facilityId: pickup }],
        }),
      );
      await deliver({ ...made.trip, stops: (withFuel.stops as Rec[]).slice(0, 2) });
      const pod = await ok(
        upload(dispatcher, { type: "pod", links: [{ kind: "trip", id: made.trip.id }] }, [PNG]),
        201,
      );
      const photo = await ok(upload(owner, { type: "scale_ticket" }, [PNG]), 201);
      const ticket = await ok(
        send(owner, "POST", "/v1/scale-tickets", {
          truckId: made.truck.id,
          tripId: made.trip.id,
          weighedAt: new Date().toISOString(),
          grossLbs: 70_000,
          documentIds: [photo.id],
        }),
        201,
      );
      await ok(send(owner, "POST", "/v1/invoices", { loadId: made.load.id }), 201);
      const voidIt = () => send(owner, "POST", `/v1/scale-tickets/${ticket.id}/void`, { reason: "Twice" });
      await refused(voidIt(), 409, "document-in-use");
      const second = await ok(
        send(owner, "POST", "/v1/loads", {
          customerId,
          stops: [
            { type: "pickup", facilityId: pickup, appointmentStart: "2026-12-03T08:00" },
            { type: "delivery", facilityId: delivery, appointmentStart: "2026-12-04T09:00" },
          ],
          rateItems: [{ type: "linehaul", amount: 500 }],
        }),
        201,
      );
      const join = () =>
        send(dispatcher, "PATCH", `/v1/trips/${made.trip.id}`, {
          stops: [
            ...(withFuel.stops as Rec[]).map((s) => ({ id: s.id })),
            ...(second.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
          ],
        });
      await refused(join(), 409, "document-in-use");
      for (const d of [pod, photo])
        await ok(
          relink(owner, d.id, [
            ...(d === photo
              ? [{ kind: "scaleTicket", id: ticket.id }]
              : [{ kind: "trip", id: made.trip.id }]),
            { kind: "load", id: made.load.id },
          ]),
        );
      await ok(join());
      await ok(voidIt());
    });

    it("a relink and a trip's stop writes take their locks in one order", async () => {
      const { bol, load, trip } = await invoiced();
      const stop = (trip.stops as Rec[])[1] as Rec;
      for (let i = 0; i < 8; i++) {
        const [a, b] = await Promise.all([
          relink(owner, bol.id, [
            { kind: "load", id: load.id },
            ...(i % 2 ? [{ kind: "trip", id: trip.id }] : []),
          ]),
          send(dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${stop.id}`, { notes: `Dock ${i}` }),
        ]);
        expect([a.status, b.status]).toEqual([200, 200]);
      }
    });

    it("a relink waits for an invoice being issued, and is then refused", async () => {
      const made = await dispatchedTrip();
      const bol = await ok(
        upload(dispatcher, { type: "bol", links: [{ kind: "load", id: made.load.id }] }, [PDF]),
        201,
      );
      const [some] = await t.db
        .select({ invoiceId: loadTable.invoiceId })
        .from(loadTable)
        .where(isNotNull(loadTable.invoiceId))
        .limit(1);
      let release = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      let locked = () => {};
      const lockTaken = new Promise<void>((r) => {
        locked = r;
      });
      // Issuing: the load is locked, its documents counted, then it is stamped.
      const issuing = t.db.transaction(async (tx) => {
        await tx.select().from(loadTable).where(eq(loadTable.id, made.load.id)).for("update");
        locked();
        await held;
        await tx
          .update(loadTable)
          .set({ invoiceId: some?.invoiceId as string })
          .where(eq(loadTable.id, made.load.id));
      });
      await lockTaken;
      const res = relink(owner, bol.id, []);
      await new Promise((r) => setTimeout(r, 300));
      release();
      await issuing;
      await refused(res, 409, "document-in-use");
    });
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/documents");
  await expectPages(t.app, driverUser, "/v1/documents");
});
