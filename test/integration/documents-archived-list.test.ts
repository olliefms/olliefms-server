import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { principal } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Placeholder password for accounts this file creates. Not a deployed credential.
const PASSWORD = "correct horse battery";

type H = Record<string, string>;

// Leading bytes the sniffer accepts as JPEG. A suffix makes each page's name unique.
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

type SecretDoc = {
  id: string;
  type: string;
  notes: string;
  title: string;
  tag: string;
  filename: string;
};

let t: TestApp;
let storeDir: string;
let owner: H;
let dispatcher: H;
let driverUser: H;
let device: H;
let customerId: string;
let pickup: string;
let delivery: string;
let danId: string;
let tripId: string;
let loadId: string;
let truckId: string;
let n = 0;

beforeAll(async () => {
  storeDir = await mkdtemp(join(tmpdir(), "olliefms-docs-archived-"));
  t = await testApp({ DOCUMENT_STORE_PATH: storeDir, DOCUMENT_MAX_MB: "1" });
  await createUser(t, { username: "arch-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "arch-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "arch-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "arch-owner")).headers;
  dispatcher = (await accessTokenFor(t, "arch-dispatcher")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Archive Shipper" }), 201)).id;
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
  pickup = await place("Archive pickup");
  delivery = await place("Archive delivery");
  const [driverPrincipal] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, "arch-driver"));
  danId = (
    await ok(
      send(owner, "POST", "/v1/drivers", { name: "Ada Archive", principalId: driverPrincipal?.id }),
      201,
    )
  ).id;
  driverUser = (await accessTokenFor(t, "arch-driver")).headers;

  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: "ARCH-1" }), 201);
  truckId = truck.id;
  await ok(send(owner, "PUT", `/v1/trucks/${truckId}/roster`, { driverIds: [danId] }));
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
  loadId = load.id;
  const trip = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId,
      driverId: danId,
      stops: (load.stops as { id: string }[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  tripId = trip.id;
  await ok(send(dispatcher, "PUT", `/v1/trips/${tripId}/dispatch`));
  const enrolled = await enrol(t, owner, { truckId, name: "Archive tablet" });
  device = (await unlock(t.app, enrolled.device.id, enrolled.secret)).headers;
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

function upload(h: H, metadata: unknown, page: { bytes: Uint8Array; filename: string }) {
  const form = new FormData();
  form.set("metadata", JSON.stringify(metadata));
  form.append("page", new Blob([page.bytes as Uint8Array<ArrayBuffer>]), page.filename);
  return t.app.request("/v1/documents", { method: "POST", headers: h, body: form });
}

async function ok(
  res: Response | Promise<Response>,
  status = 200,
): Promise<{ id: string; [k: string]: unknown }> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return r.status === 204 ? { id: "" } : ((await r.json()) as { id: string });
}

async function read(h: H, path: string) {
  const res = await send(h, "GET", path);
  return { status: res.status, body: await res.text() };
}

// Markers that identify the archived record: its id and the title, notes, tag,
// and page filename the list would return with it.
function markers(doc: SecretDoc) {
  return [doc.id, doc.notes, doc.title, doc.tag, doc.filename];
}

function expectHidden(body: string, doc: SecretDoc, where: string) {
  for (const marker of markers(doc)) {
    expect(body, `${where} still returned ${marker}`).not.toContain(marker);
  }
}

// Collected so one run reports every caller and query. A 200 is judged by its
// items, so a filter value echoed only in an error body is not a leak.
const leaks: string[] = [];

function collectLeak(status: number, body: string, doc: SecretDoc, where: string) {
  let haystack = body;
  if (status === 200) {
    try {
      const parsed = JSON.parse(body) as { items?: unknown };
      if (parsed.items !== undefined) haystack = JSON.stringify(parsed.items);
    } catch {
      haystack = body;
    }
  }
  const watched = status === 200 ? markers(doc) : [doc.id, doc.notes, doc.title, doc.filename];
  for (const marker of watched) {
    if (haystack.includes(marker)) leaks.push(`${where} returned ${marker}`);
  }
}

async function expectListed(h: H, query: string, doc: SecretDoc) {
  const { status, body } = await read(h, `/v1/documents?${query}`);
  expect(status, body).toBe(200);
  expect(body, query).toContain(doc.id);
  expect(body, query).toContain(doc.notes);
  expect(body, query).toContain(doc.title);
  expect(body, query).toContain(doc.tag);
  expect(body, query).toContain(doc.filename);
}

// Every list shape that shares the archived filter. A caller limited to their
// own documents must not receive the record through any of them.
async function expectListHides(h: H, doc: SecretDoc, who: string) {
  const queries = [
    "limit=200",
    "archived=false&limit=200",
    "archived=true&limit=200",
    `archived=true&limit=200&type=${encodeURIComponent(doc.type)}`,
    `archived=true&limit=200&q=${encodeURIComponent("title")}`,
    `archived=true&limit=200&tag=${encodeURIComponent(doc.tag)}`,
    `archived=true&limit=200&loadId=${loadId}`,
    `archived=true&limit=200&tripId=${tripId}`,
    `archived=true&limit=200&truckId=${truckId}`,
  ];
  for (const query of queries) {
    const res = await read(h, `/v1/documents?${query}`);
    collectLeak(res.status, res.body, doc, `${who} GET /v1/documents?${query}`);
  }
}

async function expectDirectReadHides(h: H, doc: SecretDoc, who: string) {
  const byId = await read(h, `/v1/documents/${doc.id}`);
  if (byId.status === 200) leaks.push(`${who} GET /v1/documents/{id} returned the archived document`);
  collectLeak(byId.status, byId.body, doc, `${who} GET /v1/documents/{id}`);

  const page = await send(h, "GET", `/v1/documents/${doc.id}/pages/1/content`);
  const pageBytes = new Uint8Array(await page.arrayBuffer());
  const looksLikePage =
    pageBytes.length >= 3 && pageBytes[0] === 0xff && pageBytes[1] === 0xd8 && pageBytes[2] === 0xff;
  if (page.status === 200 || page.status === 304 || looksLikePage) {
    leaks.push(`${who} received archived page bytes`);
  }

  const link = await send(h, "POST", `/v1/documents/${doc.id}/pages/1/link`);
  const linkBody = await link.text();
  if (link.status === 200) leaks.push(`${who} created a page link for an archived document`);
  collectLeak(link.status, linkBody, doc, `${who} POST page link`);
}

function paper(label: string, type: string) {
  n += 1;
  const notes = `customer contact ${label} ${n} personnel detail`;
  const title = `title ${label} ${n}`;
  const tag = `tag${label}${n}`;
  const filename = `file-${label}-${n}.jpg`;
  const bytes = new Uint8Array([...JPEG, n]);
  return { notes, title, tag, filename, bytes, type };
}

async function createDoc(
  h: H,
  meta: { type: string; notes: string; title: string; tag: string; links?: unknown; audience?: unknown },
  page: { bytes: Uint8Array; filename: string },
): Promise<SecretDoc> {
  const created = await ok(
    upload(
      h,
      {
        type: meta.type,
        title: meta.title,
        notes: meta.notes,
        tags: [meta.tag],
        ...(meta.links === undefined ? {} : { links: meta.links }),
        ...(meta.audience === undefined ? {} : { audience: meta.audience }),
      },
      page,
    ),
    201,
  );
  return {
    id: created.id,
    type: meta.type,
    notes: meta.notes,
    title: meta.title,
    tag: meta.tag,
    filename: page.filename,
  };
}

describe("archived documents stay out of own-reach lists", () => {
  it("hides an office-archived document from the driver and truck device that could read it before", async () => {
    leaks.length = 0;
    const bol = paper("bol", "bol");
    const onLoad = await createDoc(
      dispatcher,
      {
        type: bol.type,
        notes: bol.notes,
        title: bol.title,
        tag: bol.tag,
        links: [{ kind: "load", id: loadId }],
      },
      bol,
    );
    const manual = paper("manual", "manual");
    const forDrivers = await createDoc(
      dispatcher,
      {
        type: manual.type,
        notes: manual.notes,
        title: manual.title,
        tag: manual.tag,
        audience: [{ kind: "allDrivers" }],
      },
      manual,
    );
    const pod = paper("pod", "pod");
    const ownUpload = await createDoc(
      driverUser,
      {
        type: pod.type,
        notes: pod.notes,
        title: pod.title,
        tag: pod.tag,
        links: [{ kind: "trip", id: tripId }],
      },
      pod,
    );
    const registration = paper("registration", "registration");
    const onTruck = await createDoc(
      dispatcher,
      {
        type: registration.type,
        notes: registration.notes,
        title: registration.title,
        tag: registration.tag,
        links: [{ kind: "truck", id: truckId }],
      },
      registration,
    );
    const stranger = paper("stranger", "policy");
    const neverTheirs = await createDoc(
      dispatcher,
      {
        type: stranger.type,
        notes: stranger.notes,
        title: stranger.title,
        tag: stranger.tag,
      },
      stranger,
    );

    // The driver and the device can read these before anyone archives them.
    // The truck registration is the device's, through the truck link.
    for (const doc of [onLoad, forDrivers, ownUpload]) {
      await expectListed(driverUser, "limit=200", doc);
      await expectListed(device, "limit=200", doc);
    }
    await expectListed(device, "limit=200", onTruck);
    const driverBeforeTruck = await read(driverUser, "/v1/documents?limit=200");
    expectHidden(driverBeforeTruck.body, onTruck, "driver before archive, truck-only document");
    const beforeStranger = await read(driverUser, "/v1/documents?limit=200");
    expectHidden(beforeStranger.body, neverTheirs, "driver before archive, unrelated document");

    // The dispatcher archives their own uploads. The owner archives the
    // driver's upload, which a dispatcher cannot.
    for (const id of [onLoad.id, forDrivers.id, onTruck.id, neverTheirs.id]) {
      expect((await send(dispatcher, "DELETE", `/v1/documents/${id}`)).status).toBe(204);
    }
    expect((await send(owner, "DELETE", `/v1/documents/${ownUpload.id}`)).status).toBe(204);

    // Plain blobs:read still lists what was archived.
    for (const doc of [onLoad, forDrivers, ownUpload, onTruck, neverTheirs]) {
      await expectListed(owner, "archived=true&limit=200", doc);
      const active = await read(owner, "/v1/documents?archived=false&limit=200");
      expect(active.status, active.body).toBe(200);
      expectHidden(active.body, doc, "office active list");
    }

    // Own reach does not, on the list or on the routes that already hide it.
    for (const doc of [onLoad, forDrivers, ownUpload, neverTheirs]) {
      await expectListHides(driverUser, doc, "driver");
      await expectListHides(device, doc, "device");
      await expectDirectReadHides(driverUser, doc, "driver");
      await expectDirectReadHides(device, doc, "device");
    }
    await expectListHides(device, onTruck, "device");
    await expectDirectReadHides(device, onTruck, "device");
    await expectListHides(driverUser, onTruck, "driver");
    expect(leaks, leaks.join("\n")).toEqual([]);
  });
});
