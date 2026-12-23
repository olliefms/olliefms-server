import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { oauthClient, principal } from "../../src/db/schema/index.js";
import { writeEvent } from "../../src/events/journal.js";
import { liveEventReader } from "../../src/events/names.js";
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
let customerId: string;
let newLoad: () => Promise<Rec>;
let seat: Rec;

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
  customerId = customer.id;
  newLoad = () =>
    ok(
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
  load = await newLoad();
  seat = { truckId: truck.id, driverId: profile.id };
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
    // A token of theirs narrowed to fewer scopes shows no more.
    const narrow = await accessTokenFor(t, "dan", [SCOPE.eventsRead, SCOPE.checkCallsReadSelf]);
    expect(await names(narrow.headers)).toEqual(await names(driver));
    // Safety holds no trip scope and is the office all the same.
    const [byOwner] = await history(safety, "entityKind=truck");
    expect(byOwner?.actorName).toBeTruthy();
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

describe("a program that nobody registered", () => {
  const nameAs = async (clientId: string) => {
    const app = await firstPartyClient(t);
    // The program's own row, and an event of its doing.
    await t.pool.query(
      `insert into events (tenant_id, type, entity_kind, entity_id, actor_kind, client_id)
       select tenant_id, 'load.updated', 'load', $1, 'user', $1 from oauth_client where client_id = $2`,
      [clientId, app],
    );
    return (await history(dispatcher, `entityId=${encodeURIComponent(clientId)}`))[0]?.clientName;
  };
  const row = (clientId: string, kind: "metadata" | "dynamic", name: string) =>
    t.db.insert(oauthClient).values({
      clientId,
      kind,
      name,
      redirectUris: ["https://claude.ai/cb"],
      tokenEndpointAuthMethod: "none",
      grantTypes: ["authorization_code"],
      ...(kind === "metadata" ? { metadataExpiresAt: new Date() } : {}),
    });

  it("is named with its host, or as unverified", async () => {
    const address = "https://claude.ai/oauth/some-client";
    await row(address, "metadata", "Claude");
    await row("self-made", "dynamic", appName ?? "");
    expect(await nameAs(address)).toBe("Claude (claude.ai)");
    expect(await nameAs("self-made")).toBe(`${appName} (unverified)`);
    expect(await nameAs("removed-since")).toBeNull();
  });

  it("costs an event its program's name, never the event, when the name can't be read", async () => {
    const [last] = await history(owner, "order=newest&entityKind=trip");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const fail = () => Promise.reject(new Error("no names today"));
      const event = await liveEventReader({ db: t.db, builtin: { clientNames: fail } })(last?.id);
      expect(event).toMatchObject({ id: last?.id, actorName: last?.actorName, clientName: null });
      expect(error).toHaveBeenCalledOnce();
    } finally {
      error.mockRestore();
    }
    // With an external identity provider there is nobody to ask.
    expect(await liveEventReader({ db: t.db })(last?.id)).toMatchObject({ clientName: null });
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

  it("adds a trip's expenses, scale tickets and permits, with the papers of each", async () => {
    const expense = await ok(
      send(owner, "POST", "/v1/expenses", {
        category: "scale",
        amount: 9,
        paidBy: "company",
        tripId: trip.id,
        loadId: load.id,
      }),
      201,
    );
    const ticket = await ok(
      send(owner, "POST", "/v1/scale-tickets", {
        tripId: trip.id,
        axleGroups: [
          { kind: "steer", weightLbs: 11_000 },
          { kind: "drive", weightLbs: 30_000 },
          { kind: "trailer", weightLbs: 30_000 },
        ],
      }),
      201,
    );
    const permit = await ok(
      send(owner, "POST", "/v1/compliance/records", {
        kind: "permit",
        type: "trip_permit",
        truckId: truck.id,
        tripId: trip.id,
      }),
      201,
    );
    const receipt = await upload(owner, [{ kind: "expense", id: expense.id }]);
    const photo = await upload(owner, [{ kind: "scaleTicket", id: ticket.id }]);
    const scan = await upload(owner, [{ kind: "complianceRecord", id: permit.id }]);
    const of = async (kind: string, id: string) =>
      (await history(owner, `entityKind=${kind}&entityId=${id}&related=true`)).map((e) => e.entityId);
    expect(await of("trip", trip.id)).toEqual(
      expect.arrayContaining([expense, ticket, permit, receipt, photo, scan].map((r) => r.id)),
    );
    const onLoad = await of("load", load.id);
    // The trip carries this load alone, so its ticket's photo is the load's too.
    expect(onLoad).toEqual(expect.arrayContaining([expense.id, receipt.id, photo.id]));
    expect(onLoad).not.toContain(permit.id);
  });

  it("gives a load the papers of the trip that hauled it, by the rule invoices go by", async () => {
    const [a, b] = [await newLoad(), await newLoad()];
    const shared = await ok(
      send(dispatcher, "POST", "/v1/trips", {
        ...seat,
        stops: [a.stops[0], b.stops[0], a.stops[1], b.stops[1]].map((s: Rec) => ({ loadStopId: s.id })),
      }),
      201,
    );
    const podOfA = await upload(dispatcher, [{ kind: "tripStop", id: shared.stops[2].id }]);
    const ofBoth = await upload(dispatcher, [{ kind: "trip", id: shared.id }]);
    const alone = await upload(dispatcher, [{ kind: "trip", id: trip.id }]);
    const of = async (l: Rec) =>
      (await history(owner, `entityKind=load&entityId=${l.id}&related=true`)).map((e) => e.entityId);
    expect(await of(a)).toContain(podOfA.id);
    expect(await of(b)).not.toContain(podOfA.id);
    // A paper of a whole trip with two loads names neither.
    expect(await of(a)).not.toContain(ofBoth.id);
    expect(await of(load)).toContain(alone.id);
  });

  it("adds a load's invoices", async () => {
    const guarantee = await ok(
      send(owner, "POST", "/v1/loads", {
        customerId,
        kind: "administrative",
        rateItems: [{ type: "other", description: "Weekly guarantee", amount: 10 }],
      }),
      201,
    );
    const invoice = await ok(send(owner, "POST", "/v1/invoices", { loadId: guarantee.id }), 201);
    const whole = await history(owner, `entityKind=load&entityId=${guarantee.id}&related=true`);
    expect(whole.map((e) => e.entityId)).toContain(invoice.id);
  });

  it("shows each reader only the kinds they see", async () => {
    // Safety reads documents, weights and permits, not trips, check calls or expenses.
    const kinds = new Set(
      (await history(safety, `entityKind=trip&entityId=${trip.id}&related=true`)).map((e) => e.entityKind),
    );
    expect(kinds).toEqual(new Set(["document", "scale_ticket", "compliance_record"]));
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
