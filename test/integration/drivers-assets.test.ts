import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rosterAt } from "../../src/assets/store.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { events, principal, truckSeat } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;
let driverUser: H;
let terminalId: string;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "da-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "da-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "da-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "da-owner")).headers;
  dispatcher = (await accessTokenFor(t, "da-dispatcher")).headers;
  driverUser = (await accessTokenFor(t, "da-driver")).headers;
  const res = await send(owner, "POST", "/v1/terminals", {
    name: "Memphis",
    timezone: "America/Chicago",
    payRates: { loadedRatePerMile: 0.5, deadheadRatePerMile: 0.4, freeDwellMinutes: 120 },
  });
  expect(res.status, await res.clone().text()).toBe(201);
  terminalId = ((await res.json()) as Rec).id;
});
afterAll(async () => {
  await t?.stop();
});

function send(h: H, method: string, path: string, body?: unknown, extra: H = {}) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as Rec;
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

const newDriver = (name: string, extra: Record<string, unknown> = {}) =>
  ok(send(owner, "POST", "/v1/drivers", { name, ...extra }), 201);
const newTruck = (unitNumber: string, extra: Record<string, unknown> = {}) =>
  ok(send(owner, "POST", "/v1/trucks", { unitNumber, ...extra }), 201);
const newTrailer = (unitNumber: string, extra: Record<string, unknown> = {}) =>
  ok(send(owner, "POST", "/v1/trailers", { unitNumber, type: "dry_van", ...extra }), 201);

const principalOf = async (username: string) =>
  (await t.db.select({ id: principal.id }).from(principal).where(eq(principal.username, username)))[0]?.id;

describe("drivers", () => {
  it("refuses a caller without drivers:read, and lets a dispatcher write", async () => {
    expect((await send(driverUser, "GET", "/v1/drivers")).status).toBe(403);
    await ok(send(dispatcher, "POST", "/v1/drivers", { name: "Dispatched Dan" }), 201);
    expect((await send(dispatcher, "DELETE", `/v1/drivers/${terminalId}`)).status).toBe(403);
  });

  it("bases a new driver at the default terminal and keeps pay rates exact", async () => {
    const d = await newDriver("Ada Lovelace", {
      phone: " 555-0100 ",
      email: "ada@example.com",
      licenseState: "tn",
      licenseExpiresOn: "2027-06-30",
      payRates: { loadedRatePerMile: 0.525, detentionRatePerHour: 22.5 },
    });
    expect(d).toMatchObject({
      name: "Ada Lovelace",
      terminalId,
      truckId: null,
      phone: "555-0100",
      licenseState: "TN",
      licenseExpiresOn: "2027-06-30",
      payRates: {
        loadedRatePerMile: 0.525,
        deadheadRatePerMile: null,
        extraStopFee: null,
        detentionRatePerHour: 22.5,
        freeDwellMinutes: null,
      },
      archived: false,
    });
    await refused(
      send(owner, "POST", "/v1/drivers", { name: "X", payRates: { extraStopFee: 1.23456 } }),
      400,
      "validation",
    );
  });

  it("hides pay rates without pay:read and refuses them without pay:write", async () => {
    const d = await newDriver("Masked Mae", { payRates: { loadedRatePerMile: 0.6 } });
    const seen = await ok(send(dispatcher, "GET", `/v1/drivers/${d.id}`));
    expect(seen).not.toHaveProperty("payRates");
    expect(seen.name).toBe("Masked Mae");
    const terminal = await ok(send(dispatcher, "GET", `/v1/terminals/${terminalId}`));
    expect(terminal).not.toHaveProperty("payRates");
    expect((await ok(send(owner, "GET", `/v1/terminals/${terminalId}`))).payRates).toMatchObject({
      loadedRatePerMile: 0.5,
      freeDwellMinutes: 120,
    });
    await refused(
      send(dispatcher, "PATCH", `/v1/drivers/${d.id}`, { payRates: { loadedRatePerMile: 0.7 } }),
      403,
      "insufficient_scope",
    );
    await refused(
      send(dispatcher, "POST", "/v1/drivers", { name: "Y", payRates: { loadedRatePerMile: 0.7 } }),
      403,
      "insufficient_scope",
    );
    // A rate change names payRates, and its old and new rates are journalled.
    const changed = await ok(
      send(owner, "PATCH", `/v1/drivers/${d.id}`, { payRates: { loadedRatePerMile: 0.65 } }),
    );
    expect((changed.payRates as Record<string, unknown>).loadedRatePerMile).toBe(0.65);
    const [updated] = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, d.id), eq(events.type, "driver.updated")));
    expect(updated?.payload).toMatchObject({
      changed: ["payRates"],
      before: { payRates: { loadedRatePerMile: 0.6 } },
      after: { payRates: { loadedRatePerMile: 0.65 } },
    });
    // GET /v1/events shows the values only to a caller who sees pay rates on the driver.
    const eventSeen = async (h: H) => {
      const page = await ok(send(h, "GET", `/v1/events?entityId=${d.id}`));
      return (page.items as { type: string; payload: unknown }[]).find((e) => e.type === "driver.updated")
        ?.payload;
    };
    expect(await eventSeen(owner)).toMatchObject({ after: { payRates: { loadedRatePerMile: 0.65 } } });
    expect(await eventSeen(dispatcher)).toEqual({ changed: ["payRates"], before: {}, after: {} });
    // The same rate again changes nothing.
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { payRates: { loadedRatePerMile: 0.65 } }));
    const all = await t.db.select().from(events).where(eq(events.entityId, d.id));
    expect(all.map((e) => e.type)).toEqual(["driver.created", "driver.updated"]);
  });

  it("links a driver to a user's principal, which then reaches it as its own", async () => {
    const pid = await principalOf("da-driver");
    const d = await newDriver("Linked Lou", { principalId: pid });
    expect(d.principalId).toBe(pid);
    const me = await ok(send(driverUser, "GET", "/v1/me"));
    expect(me.driverProfileId).toBe(d.id);
    await refused(
      send(owner, "POST", "/v1/drivers", { name: "Twin", principalId: pid }),
      409,
      "principal-unavailable",
    );
    await refused(
      send(owner, "POST", "/v1/drivers", {
        name: "Ghost",
        principalId: "00000000-0000-7000-8000-000000000001",
      }),
      409,
      "principal-unavailable",
    );
    // Archived, the driver links to nothing.
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { archived: true }));
    expect((await ok(send(driverUser, "GET", "/v1/me"))).driverProfileId).toBeNull();
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { archived: false }));
    expect((await ok(send(driverUser, "GET", "/v1/me"))).driverProfileId).toBe(d.id);
  });

  it("refuses a missing or archived terminal", async () => {
    await refused(
      send(owner, "POST", "/v1/drivers", { name: "Z", terminalId: "00000000-0000-7000-8000-000000000002" }),
      409,
      "terminal-unavailable",
    );
  });

  it("lists drivers by name and terminal", async () => {
    const list = await ok(send(owner, "GET", `/v1/drivers?q=lovelace&terminalId=${terminalId}`));
    expect((list.items as Rec[]).map((d) => d.name)).toEqual(["Ada Lovelace"]);
  });
});

describe("the driver's own profile", () => {
  it("keeps the fleet's licence, CDL, medical and hire fields", async () => {
    const d = await newDriver("Cora CDL", {
      cdlClass: "A",
      cdlEndorsements: ["T", "H", "T"],
      medicalCardExpiresOn: "2027-01-31",
      hiredOn: "2024-03-01",
      dateOfBirth: "1985-07-04",
    });
    expect(d).toMatchObject({
      cdlClass: "A",
      cdlEndorsements: ["H", "T"],
      medicalCardExpiresOn: "2027-01-31",
      hiredOn: "2024-03-01",
      dateOfBirth: "1985-07-04",
      hasPet: null,
      smokes: null,
      declaredAt: null,
    });
    await refused(send(owner, "POST", "/v1/drivers", { name: "Bad", cdlClass: "D" }), 400, "validation");
    await refused(
      send(owner, "POST", "/v1/drivers", { name: "Bad", cdlEndorsements: ["Q"] }),
      400,
      "validation",
    );
  });

  it("shows date of birth and licence number only with compliance:read", async () => {
    const d = await newDriver("Ida Identity", {
      licenseNumber: "D1234567",
      licenseState: "TN",
      dateOfBirth: "1990-02-14",
    });
    await createUser(t, {
      username: "da-board",
      password: PASSWORD,
      roles: [],
      extraScopes: [SCOPE.driversRead],
    });
    const board = (await accessTokenFor(t, "da-board")).headers;
    const seen = await ok(send(board, "GET", `/v1/drivers/${d.id}`));
    expect(seen).not.toHaveProperty("dateOfBirth");
    expect(seen).not.toHaveProperty("licenseNumber");
    expect(seen).toMatchObject({ licenseState: "TN" });
    const listed = (await ok(send(board, "GET", "/v1/drivers?q=Ida"))).items as Rec[];
    expect(listed[0]).not.toHaveProperty("dateOfBirth");
    // Owners, fleet managers and dispatchers hold compliance:read.
    expect(await ok(send(dispatcher, "GET", `/v1/drivers/${d.id}`))).toMatchObject({
      licenseNumber: "D1234567",
      dateOfBirth: "1990-02-14",
    });
  });

  it("lets a linked driver read their profile and change only the driver-editable fields", async () => {
    const mine = await ok(send(driverUser, "GET", "/v1/me/driver"));
    expect(mine.name).toBe("Linked Lou");
    expect(mine.editableFields).toEqual([
      "phone",
      "email",
      "hasPet",
      "smokes",
      "emergencyContact",
      "mailingAddress",
    ]);
    expect(mine).not.toHaveProperty("payRates");
    // A driver sees their own identity details without compliance:read.
    expect(mine).toHaveProperty("dateOfBirth");
    expect(mine).toHaveProperty("licenseNumber");
    const declared = await ok(
      send(driverUser, "PATCH", "/v1/me/driver", { hasPet: true, smokes: false, phone: "555-0199" }),
    );
    expect(declared).toMatchObject({ hasPet: true, smokes: false, phone: "555-0199" });
    expect(declared.declaredAt).not.toBeNull();
    const [event] = (
      await t.db
        .select()
        .from(events)
        .where(and(eq(events.entityId, mine.id), eq(events.type, "driver.updated")))
    ).slice(-1);
    expect(event?.payload).toMatchObject({
      changed: ["phone", "hasPet", "smokes"],
      before: { hasPet: null, smokes: null },
      after: { phone: "555-0199", hasPet: true, smokes: false },
    });
    await refused(send(driverUser, "PATCH", "/v1/me/driver", { licenseNumber: "X1" }), 400, "validation");
    await refused(send(driverUser, "PATCH", "/v1/me/driver", { cdlClass: "A" }), 400, "validation");
    // The fleet sees the declaration.
    expect((await ok(send(dispatcher, "GET", `/v1/drivers/${mine.id}`))).hasPet).toBe(true);
    // A phone change alone leaves declaredAt as it was.
    const again = await ok(send(driverUser, "PATCH", "/v1/me/driver", { phone: "555-0100" }));
    expect(again.declaredAt).toBe(declared.declaredAt);
  });

  it("answers 404 to a caller with no driver profile, and refuses one without me:write", async () => {
    await refused(send(owner, "GET", "/v1/me/driver"), 404, "not-found");
    await refused(send(owner, "PATCH", "/v1/me/driver", { hasPet: false }), 404, "not-found");
    const readOnly = (await accessTokenFor(t, "da-driver", [SCOPE.meRead])).headers;
    await refused(send(readOnly, "PATCH", "/v1/me/driver", { hasPet: false }), 403, "insufficient_scope");
  });
});

describe("trucks and trailers", () => {
  it("keeps unit numbers unique among active assets, ignoring case", async () => {
    const a = await newTruck("T-100", { vin: "1xkwd49x0rj123456", plateState: "ga", year: 2022 });
    expect(a).toMatchObject({
      unitNumber: "T-100",
      vin: "1XKWD49X0RJ123456",
      plateState: "GA",
      terminalId,
      driverIds: [],
      trailerIds: [],
    });
    await refused(send(owner, "POST", "/v1/trucks", { unitNumber: "t-100" }), 409, "name-taken");
    // A trailer may share a truck's number.
    await newTrailer("T-100");
    await ok(send(owner, "PATCH", `/v1/trucks/${a.id}`, { archived: true }));
    const b = await newTruck("t-100");
    // Restoring the archived one would clash.
    await refused(send(owner, "PATCH", `/v1/trucks/${a.id}`, { archived: false }), 409, "name-taken");
    await ok(send(owner, "PATCH", `/v1/trucks/${b.id}`, { unitNumber: "T-101" }));
    await ok(send(owner, "PATCH", `/v1/trucks/${a.id}`, { archived: false }));
  });

  it("keeps trailer numbers unique per owner (issue #88)", async () => {
    const own = (await ok(
      send(owner, "POST", "/v1/trailers", { unitNumber: "OW-1", type: "dry_van" }),
      201,
    )) as Rec;
    // Another owner's trailer may carry the fleet's number.
    const landstar = (await ok(
      send(owner, "POST", "/v1/trailers", {
        unitNumber: "ow-1",
        type: "dry_van",
        ownership: "carrier",
        ownerName: "Landstar",
      }),
      201,
    )) as Rec;
    // The same owner twice is refused, owner name case ignored.
    await refused(
      send(owner, "POST", "/v1/trailers", {
        unitNumber: "OW-1",
        type: "reefer",
        ownership: "customer",
        ownerName: "LANDSTAR",
      }),
      409,
      "name-taken",
    );
    // The fleet's own share one key, whatever the lessor's name.
    await refused(
      send(owner, "POST", "/v1/trailers", { unitNumber: "OW-1", type: "dry_van", ownerName: "Penske" }),
      409,
      "name-taken",
    );
    // Changing the owner is checked too.
    await refused(
      send(owner, "PATCH", `/v1/trailers/${landstar.id}`, { ownership: "fleet" }),
      409,
      "name-taken",
    );
    await ok(send(owner, "PATCH", `/v1/trailers/${landstar.id}`, { ownerName: "Schneider" }));
    await ok(send(owner, "PATCH", `/v1/trailers/${own.id}`, { archived: true }));
    await ok(send(owner, "PATCH", `/v1/trailers/${landstar.id}`, { ownership: "fleet" }));
    // Restoring the archived one would clash with the fleet's own now.
    await refused(send(owner, "PATCH", `/v1/trailers/${own.id}`, { archived: false }), 409, "name-taken");
  });

  it("marks out of service with a reason, and clears the reason back in service", async () => {
    const tr = await newTruck("T-OOS");
    const out = await ok(
      send(owner, "PATCH", `/v1/trucks/${tr.id}`, { outOfService: true, outOfServiceReason: "Brakes" }),
    );
    expect(out).toMatchObject({ outOfService: true, outOfServiceReason: "Brakes" });
    const listed = await ok(send(dispatcher, "GET", "/v1/trucks?outOfService=true"));
    expect((listed.items as Rec[]).map((x) => x.id)).toEqual([tr.id]);
    const back = await ok(send(owner, "PATCH", `/v1/trucks/${tr.id}`, { outOfService: false }));
    expect(back).toMatchObject({ outOfService: false, outOfServiceAt: null, outOfServiceReason: null });
    await refused(
      send(owner, "PATCH", `/v1/trucks/${tr.id}`, { outOfServiceReason: "x" }),
      400,
      "validation",
    );
  });

  it("refuses an unknown trailer type", async () => {
    await refused(
      send(owner, "POST", "/v1/trailers", { unitNumber: "Q1", type: "spaceship" }),
      400,
      "validation",
    );
  });
});

describe("rosters and trailers", () => {
  let truckA: Rec;
  let truckB: Rec;
  let d1: Rec;
  let d2: Rec;
  let d3: Rec;

  beforeAll(async () => {
    truckA = await newTruck("R-1");
    truckB = await newTruck("R-2");
    d1 = await newDriver("Seat One");
    d2 = await newDriver("Seat Two");
    d3 = await newDriver("Seat Three");
  });

  const roster = (h: H, truck: Rec, driverIds: unknown[]) =>
    send(h, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds });

  it("seats a team, refuses a third driver, and moves a driver between trucks", async () => {
    const team = [d1.id as string, d2.id as string].sort();
    expect((await ok(roster(dispatcher, truckA, [d2.id, d1.id]))).driverIds).toEqual(team);
    await refused(roster(owner, truckA, [d1.id, d2.id, d3.id]), 400, "validation");
    expect((await ok(send(owner, "GET", `/v1/drivers/${d2.id}`))).truckId).toBe(truckA.id);
    const before = new Date();
    const b = await ok(roster(owner, truckB, [d2.id]));
    expect(b.driverIds).toEqual([d2.id]);
    expect((await ok(send(owner, "GET", `/v1/trucks/${truckA.id}`))).driverIds).toEqual([d1.id]);
    // Both trucks' changes are events.
    const changed = await t.db
      .select()
      .from(events)
      .where(and(eq(events.type, "truck.updated"), eq(events.entityId, truckA.id)));
    expect(changed.at(-1)?.payload).toEqual({
      changed: ["driverIds"],
      before: { driverIds: team },
      after: { driverIds: [d1.id] },
      driverIds: [d1.id],
    });
    // History: d2 sat in A until the move.
    expect(await rosterAt(t.db, truckA.id, new Date(before.getTime() - 1))).toEqual(team);
    expect(await rosterAt(t.db, truckA.id, new Date())).toEqual([d1.id]);
  });

  it("keeps a seat that does not change", async () => {
    const seats = async () => t.db.select().from(truckSeat).where(eq(truckSeat.driverId, d1.id));
    const was = await seats();
    await ok(roster(owner, truckA, [d1.id]));
    expect(await seats()).toEqual(was);
  });

  it("refuses an archived driver or truck, and archiving what is in use", async () => {
    await refused(send(owner, "PATCH", `/v1/drivers/${d1.id}`, { archived: true }), 409, "driver-in-use");
    await refused(send(owner, "PATCH", `/v1/trucks/${truckA.id}`, { archived: true }), 409, "asset-in-use");
    await ok(send(owner, "PATCH", `/v1/drivers/${d3.id}`, { archived: true }));
    await refused(roster(owner, truckA, [d3.id]), 409, "driver-unavailable");
    await refused(roster(owner, truckA, ["00000000-0000-7000-8000-000000000003"]), 409, "driver-unavailable");
    const idle = await newTruck("R-idle");
    await ok(send(owner, "PATCH", `/v1/trucks/${idle.id}`, { archived: true }));
    await refused(roster(owner, idle, [d3.id]), 409, "asset-unavailable");
    expect(
      (await send(owner, "PUT", "/v1/trucks/00000000-0000-7000-8000-000000000004/roster", { driverIds: [] }))
        .status,
    ).toBe(404);
  });

  it("refuses deleting what has history, and deletes what has none", async () => {
    await refused(send(owner, "DELETE", `/v1/drivers/${d1.id}`), 409, "driver-in-use");
    await refused(send(owner, "DELETE", `/v1/trucks/${truckA.id}`), 409, "asset-in-use");
    const fresh = await newDriver("Mistake");
    expect((await send(owner, "DELETE", `/v1/drivers/${fresh.id}`)).status).toBe(204);
    expect((await send(owner, "GET", `/v1/drivers/${fresh.id}`)).status).toBe(404);
    const freshTruck = await newTruck("Oops");
    expect((await send(dispatcher, "DELETE", `/v1/trucks/${freshTruck.id}`)).status).toBe(403);
    expect((await send(owner, "DELETE", `/v1/trucks/${freshTruck.id}`)).status).toBe(204);
  });

  it("hooks trailers front to back, moves and reorders them", async () => {
    const t1 = await newTrailer("H-1");
    const t2 = await newTrailer("H-2", { type: "reefer", lengthFeet: 53 });
    const a = await ok(
      send(owner, "PUT", `/v1/trucks/${truckA.id}/trailers`, { trailerIds: [t1.id, t2.id] }),
    );
    expect(a.trailerIds).toEqual([t1.id, t2.id]);
    expect((await ok(send(owner, "GET", `/v1/trailers/${t2.id}`))).truckId).toBe(truckA.id);
    const swapped = await ok(
      send(owner, "PUT", `/v1/trucks/${truckA.id}/trailers`, { trailerIds: [t2.id, t1.id] }),
    );
    expect(swapped.trailerIds).toEqual([t2.id, t1.id]);
    await refused(send(owner, "PATCH", `/v1/trailers/${t1.id}`, { archived: true }), 409, "asset-in-use");
    await ok(send(owner, "PUT", `/v1/trucks/${truckB.id}/trailers`, { trailerIds: [t1.id] }));
    expect((await ok(send(owner, "GET", `/v1/trucks/${truckA.id}`))).trailerIds).toEqual([t2.id]);
    await refused(send(owner, "DELETE", `/v1/trailers/${t1.id}`), 409, "asset-in-use");
  });

  it("shows a truck device the drivers seated in its truck", async () => {
    const { device, secret } = await enrol(t, owner, { truckId: truckA.id, name: "Cab A" });
    const { token } = await unlock(t.app, device.id, secret);
    const me = await ok(send({ authorization: `Bearer ${token}` }, "GET", "/v1/me"));
    expect(me).toMatchObject({ truck: { id: truckA.id }, roster: [{ driverProfileId: d1.id }] });
  });

  it("refuses archiving a terminal that active drivers or assets are based at", async () => {
    const other = await ok(
      send(owner, "POST", "/v1/terminals", { name: "Spare", timezone: "America/Chicago" }),
      201,
    );
    await newDriver("Spare Sam", { terminalId: other.id });
    await refused(
      send(owner, "PATCH", `/v1/terminals/${other.id}`, { archived: true }),
      409,
      "terminal-in-use",
    );
  });

  it("replays a roster change with the same Idempotency-Key", async () => {
    const key = { "idempotency-key": "roster-replay-1" };
    const first = await ok(send(owner, "PUT", `/v1/trucks/${truckB.id}/roster`, { driverIds: [d2.id] }, key));
    const again = await ok(send(owner, "PUT", `/v1/trucks/${truckB.id}/roster`, { driverIds: [d2.id] }, key));
    expect(again).toEqual(first);
  });
});

describe("events", () => {
  it("shows driver events to drivers:read and asset events to assets:read only", async () => {
    const reader = (await accessTokenFor(t, "da-owner", [SCOPE.eventsRead, SCOPE.driversRead])).headers;
    const drivers = (await ok(send(reader, "GET", "/v1/events?entityKind=driver"))).items as Rec[];
    expect(drivers.length).toBeGreaterThan(0);
    const trucks = (await ok(send(reader, "GET", "/v1/events?entityKind=truck"))).items as Rec[];
    expect(trucks).toEqual([]);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/drivers");
  await expectPages(t.app, owner, "/v1/trucks");
  await expectPages(t.app, owner, "/v1/trailers");
});
