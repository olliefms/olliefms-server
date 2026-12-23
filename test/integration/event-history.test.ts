import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { oauthClient, principal } from "../../src/db/schema/index.js";
import { writeEvent } from "../../src/events/journal.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, switchTabletsOn, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor, firstPartyClient } from "../helpers/tokens.js";

// The names on events, and a trip's or load's whole history (related=true).

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
// biome-ignore lint/suspicious/noExplicitAny: response bodies
type Rec = Record<string, any>;

let t: TestApp;
let storeDir: string;
let owner: H;
let dispatcher: H;
let safety: H;
let driver: H;
let tablet: H;
let trip: Rec;
let load: Rec;
let truck: Rec;
let appName: string | null;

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
async function upload(h: H, links: Rec[]) {
  const form = new FormData();
  form.set("metadata", JSON.stringify({ type: "bol", links }));
  form.append("page", new Blob([`%PDF-1.7\n${Math.random()}`]), "scan.pdf");
  return ok(t.app.request("/v1/documents", { method: "POST", headers: h, body: form }), 201);
}
const history = async (h: H, query: string): Promise<Rec[]> =>
  (await ok(send(h, "GET", `/v1/events?limit=100&${query}`))).items;

beforeAll(async () => {
  storeDir = await mkdtemp(join(tmpdir(), "olliefms-history-"));
  t = await testApp({ DOCUMENT_STORE_PATH: storeDir });
  await switchTabletsOn(t.db);
  await createUser(t, { username: "olive", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "dee", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "sam", password: PASSWORD, roles: ["safety"] });
  await createUser(t, {
    username: "dan",
    password: PASSWORD,
    roles: ["driver"],
    extraScopes: [SCOPE.eventsRead],
  });
  owner = (await accessTokenFor(t, "olive")).headers;
  dispatcher = (await accessTokenFor(t, "dee")).headers;
  safety = (await accessTokenFor(t, "sam")).headers;
  const [client] = await t.db
    .select({ name: oauthClient.name })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, await firstPartyClient(t)));
  appName = client?.name ?? null;
  await t.db.update(principal).set({ displayName: "Dee Dispatch" }).where(eq(principal.username, "dee"));

  const [dan] = await t.db.select({ id: principal.id }).from(principal).where(eq(principal.username, "dan"));
  const profile = await ok(send(owner, "POST", "/v1/drivers", { name: "Dan", principalId: dan?.id }), 201);
  driver = (await accessTokenFor(t, "dan")).headers;
  truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: "T-77" }), 201);
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [profile.id] }));
  const customer = await ok(send(owner, "POST", "/v1/customers", { name: "Shipper" }), 201);
  const facility = await ok(
    send(owner, "POST", "/v1/facilities", {
      name: "Dock",
      address: { line1: "1 Main St", city: "Memphis", state: "TN" },
      lat: 35.1,
      lng: -90,
      timezone: "America/Chicago",
    }),
    201,
  );
  load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId: customer.id,
      stops: [
        { type: "pickup", facilityId: facility.id, appointmentStart: "2026-12-01T08:00" },
        { type: "delivery", facilityId: facility.id, appointmentStart: "2026-12-02T09:00" },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
  trip = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId: profile.id,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
  const device = await enrol(t, owner, { truckId: truck.id, name: "Cab tablet" });
  tablet = (await unlock(t.app, device.device.id, device.secret)).headers;
});
afterAll(async () => {
  await t?.stop();
  if (storeDir) await rm(storeDir, { recursive: true, force: true });
});

describe("names on events", () => {
  it("name the person and the program, for a reader who cannot look people up", async () => {
    const [created] = await history(dispatcher, `entityKind=trip&entityId=${trip.id}`);
    expect(appName).toBeTruthy();
    expect(created).toMatchObject({
      type: "trip.created",
      actorName: "Dee Dispatch",
      clientName: appName,
    });
    expect(created).not.toHaveProperty("names");
  });

  it("are the ones that stand when read", async () => {
    const rename = (displayName: string) =>
      t.db.update(principal).set({ displayName }).where(eq(principal.username, "dee"));
    await rename("Dee Married");
    try {
      const [created] = await history(owner, `entityKind=trip&entityId=${trip.id}`);
      expect(created?.actorName).toBe("Dee Married");
    } finally {
      await rename("Dee Dispatch");
    }
  });

  it("are null for the system and for an id that names no principal", async () => {
    const entityId = "4b0d2f0e-0000-4000-8000-000000000001";
    await writeEvent(t.db, { type: "load.updated", entityKind: "load", entityId, actor: { kind: "system" } });
    await t.pool.query(
      `insert into events (tenant_id, type, entity_kind, entity_id, actor_kind, actor_id, client_id)
       select tenant_id, 'load.updated', 'load', $1, v.kind, v.id, 'gone'
       from events, (values ('apikey', 'not-a-uuid'), ('user', 'not-a-uuid')) v(kind, id)
       where entity_id = $1`,
      [entityId],
    );
    const rows = await history(owner, `entityKind=load&entityId=${entityId}`);
    expect(rows.map((r) => [r.actorKind, r.actorName, r.clientName])).toEqual([
      ["system", null, null],
      ["apikey", null, null],
      ["user", null, null],
    ]);
  });

  it("give a tablet's truck, and tell a driver only their own", async () => {
    await ok(send(tablet, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route" }), 201);
    await ok(send(driver, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route" }), 201);
    const names = async (h: H) =>
      (await history(h, "entityKind=check_call")).map((e) => [e.actorKind, e.actorName, e.clientName]);
    const danName = (await ok(send(driver, "GET", "/v1/me"))).displayName;
    expect(await names(dispatcher)).toEqual([
      ["device", "T-77", null],
      ["user", danName, appName],
    ]);
    expect(await names(driver)).toEqual([
      ["device", null, null],
      ["user", danName, appName],
    ]);
    const trips = await history(driver, `entityKind=trip&entityId=${trip.id}`);
    expect(trips.length).toBeGreaterThan(0);
    expect(trips.every((e) => e.actorName === null && e.clientName === null)).toBe(true);
  });

  it("are in the stream's frames too, replayed and live", async () => {
    const read = async (h: H, since: string, act?: () => Promise<unknown>) => {
      const res = await send(h, "GET", `/v1/events/stream?entityKind=trip&entityId=${trip.id}${since}`);
      const reader = res.body?.getReader();
      if (!reader) throw new Error("no body");
      await act?.();
      let text = "";
      while (!/data: .+\n\n/.test(text)) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      await reader.cancel();
      return JSON.parse(/data: (.+)\n\n/.exec(text)?.[1] ?? "null") as Rec;
    };
    const change = () => ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, { notes: `n ${Math.random()}` }));
    expect(await read(dispatcher, "&since=0")).toMatchObject({
      actorName: "Dee Dispatch",
      clientName: appName,
    });
    const live = await read(dispatcher, "", change);
    expect(live.actorName).toBeTruthy();
    expect(live).not.toHaveProperty("actorId");
    expect(await read(driver, "", change)).toMatchObject({ actorName: null, clientName: null });
  });
});

describe("a whole history", () => {
  it("adds what is filed under a trip, and leaves out other trips'", async () => {
    const onTrip = await upload(dispatcher, [{ kind: "trip", id: trip.id }]);
    const onStop = await upload(dispatcher, [{ kind: "tripStop", id: trip.stops[0].id }]);
    const elsewhere = await upload(dispatcher, [{ kind: "truck", id: truck.id }]);
    const call = await ok(
      send(dispatcher, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route" }),
      201,
    );
    const query = `entityKind=trip&entityId=${trip.id}`;
    const alone = await history(owner, query);
    expect(new Set(alone.map((e) => e.entityKind))).toEqual(new Set(["trip"]));
    expect(await history(owner, `${query}&related=false`)).toEqual(alone);
    const whole = await history(owner, `${query}&related=true`);
    const seen = whole.map((e) => e.entityId);
    expect(seen).toEqual(expect.arrayContaining([trip.id, onTrip.id, onStop.id, call.id]));
    expect(seen).not.toContain(elsewhere.id);
    expect(seen).not.toContain(load.id);
    expect(whole.map((e) => e.id)).toEqual([...new Set(whole.map((e) => e.id))].sort((a, b) => a - b));

    // Newest first, a page at a time, it is the same list.
    const paged: number[] = [];
    let cursor: string | null = null;
    do {
      const page: Rec = await ok(
        send(
          owner,
          "GET",
          `/v1/events?${query}&related=true&order=newest&limit=2${cursor ? `&cursor=${cursor}` : ""}`,
        ),
      );
      paged.push(...page.items.map((e: Rec) => e.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(paged).toEqual(whole.map((e) => e.id).reverse());
  });

  it("adds a load's documents, those of its stops included", async () => {
    const onLoad = await upload(dispatcher, [{ kind: "load", id: load.id }]);
    const onStop = await upload(dispatcher, [{ kind: "loadStop", id: load.stops[0].id }]);
    const seen = (await history(owner, `entityKind=load&entityId=${load.id}&related=true`)).map(
      (e) => e.entityId,
    );
    expect(seen).toEqual(expect.arrayContaining([load.id, onLoad.id, onStop.id]));
    expect(seen).not.toContain(trip.id);
  });

  it("shows each reader only the kinds they see", async () => {
    // Safety reads documents, not trips or check calls.
    const kinds = new Set(
      (await history(safety, `entityKind=trip&entityId=${trip.id}&related=true`)).map((e) => e.entityKind),
    );
    expect(kinds).toEqual(new Set(["document"]));
  });

  it("is refused without a trip or load to be the history of", async () => {
    for (const query of [
      "related=true",
      "related=true&entityKind=trip",
      `related=true&entityId=${trip.id}`,
      `related=true&entityKind=truck&entityId=${truck.id}`,
      "related=true&entityKind=trip&entityId=nope",
      "related=true&entityKind=toString&entityId=x",
    ])
      expect((await send(owner, "GET", `/v1/events?${query}`)).status, query).toBe(400);
  });
});
