import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rosterAt } from "../../src/assets/store.js";
import { events, trailerHitch, truckSeat } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Driver classification and termination, truck ownership, equipment
// compliance dates, where trailers were dropped, backdated roster changes, and
// the billing and safety roles (the 2026-12-06 review, D5, D6, D8, D9, D10).

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const DAY = 24 * 60 * 60 * 1000;

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;
let billing: H;
let safety: H;
let yard: Rec;

beforeAll(async () => {
  t = await testApp();
  for (const role of ["owner", "dispatcher", "billing", "safety"] as const) {
    await createUser(t, { username: `cd-${role}`, password: PASSWORD, roles: [role] });
  }
  owner = (await accessTokenFor(t, "cd-owner")).headers;
  dispatcher = (await accessTokenFor(t, "cd-dispatcher")).headers;
  billing = (await accessTokenFor(t, "cd-billing")).headers;
  safety = (await accessTokenFor(t, "cd-safety")).headers;
  await ok(send(owner, "POST", "/v1/terminals", { name: "Memphis", timezone: "America/Chicago" }), 201);
  yard = await ok(
    send(owner, "POST", "/v1/facilities", {
      name: "Memphis drop yard",
      address: { line1: "1 Main St", city: "Memphis", state: "TN", postalCode: "38103" },
      lat: 35.14,
      lng: -90.05,
      timezone: "America/Chicago",
    }),
    201,
  );
});
afterAll(async () => {
  await t?.stop();
});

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
const roster = (truck: Rec, driverIds: string[], extra: Record<string, unknown> = {}) =>
  send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds, ...extra });
const hook = (truck: Rec, trailerIds: string[], extra: Record<string, unknown> = {}) =>
  send(owner, "PUT", `/v1/trucks/${truck.id}/trailers`, { trailerIds, ...extra });
const ids = (list: Rec) => (list.items as Rec[]).map((r) => r.id);
const dateIn = (days: number) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);

describe("driver classification and termination", () => {
  it("makes a driver a company driver unless told otherwise, and lists by classification", async () => {
    const company = await newDriver("Company Cal");
    expect(company).toMatchObject({ classification: "company", terminatedOn: null });
    const oo = await newDriver("Owner Olive", { classification: "owner_operator" });
    expect(oo.classification).toBe("owner_operator");
    await refused(send(owner, "POST", "/v1/drivers", { name: "X", classification: "w2" }), 400, "validation");
    const listed = await ok(send(owner, "GET", "/v1/drivers?classification=owner_operator"));
    expect(ids(listed)).toContain(oo.id);
    expect(ids(listed)).not.toContain(company.id);
  });

  it("refuses a termination date before the hire date", async () => {
    await refused(
      send(owner, "POST", "/v1/drivers", { name: "X", hiredOn: "2026-05-01", terminatedOn: "2026-04-30" }),
      400,
      "validation",
    );
    const d = await newDriver("Hired Hal", { hiredOn: "2026-05-01" });
    await refused(
      send(owner, "PATCH", `/v1/drivers/${d.id}`, { terminatedOn: "2026-04-01" }),
      400,
      "validation",
    );
    const done = await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { terminatedOn: "2026-11-30" }));
    expect(done).toMatchObject({ terminatedOn: "2026-11-30", archived: false });
  });

  it("will not seat a terminated driver, nor terminate a seated one as of today", async () => {
    const truck = await newTruck("CT-1");
    const gone = await newDriver("Gone Gus", { terminatedOn: dateIn(-3) });
    await refused(roster(truck, [gone.id]), 409, "driver-unavailable");

    const leaving = await newDriver("Leaving Lou");
    await ok(roster(truck, [leaving.id]));
    // A future last day is notice: they keep driving until then.
    await ok(send(owner, "PATCH", `/v1/drivers/${leaving.id}`, { terminatedOn: dateIn(14) }));
    await refused(
      send(owner, "PATCH", `/v1/drivers/${leaving.id}`, { terminatedOn: dateIn(-1) }),
      409,
      "driver-in-use",
    );
    await ok(roster(truck, []));
    await ok(send(owner, "PATCH", `/v1/drivers/${leaving.id}`, { terminatedOn: dateIn(-1) }));
    // Rehired: clearing the date makes them seatable again.
    await ok(send(owner, "PATCH", `/v1/drivers/${leaving.id}`, { terminatedOn: null }));
    await ok(roster(truck, [leaving.id]));
  });

  it("will not put a terminated driver on a trip", async () => {
    const truck = await newTruck("CT-2");
    const gone = await newDriver("Gone Gwen", { terminatedOn: dateIn(-1) });
    await refused(
      send(owner, "POST", "/v1/trips", { truckId: truck.id, driverId: gone.id }),
      409,
      "driver-unavailable",
    );
    const staying = await newDriver("Staying Sue", { terminatedOn: dateIn(30) });
    await ok(send(owner, "POST", "/v1/trips", { truckId: truck.id, driverId: staying.id }), 201);
  });
});

describe("truck ownership and compliance dates", () => {
  it("records who owns a truck and lists by ownership", async () => {
    const own = await newTruck("OWN-1");
    expect(own).toMatchObject({ ownership: "fleet", ownerName: null });
    const oo = await newTruck("OO-1", { ownership: "owner_operator", ownerName: "Olive Trucking LLC" });
    expect(oo).toMatchObject({ ownership: "owner_operator", ownerName: "Olive Trucking LLC" });
    await refused(
      send(owner, "POST", "/v1/trucks", { unitNumber: "X-1", ownership: "rented" }),
      400,
      "validation",
    );
    const leased = await ok(
      send(owner, "PATCH", `/v1/trucks/${own.id}`, { ownership: "leased", ownerName: "Penske" }),
    );
    expect(leased.ownership).toBe("leased");
    const listed = await ok(send(owner, "GET", "/v1/trucks?ownership=owner_operator"));
    expect(ids(listed)).toEqual([oo.id]);
  });

  it("keeps inspection and registration dates and lists what falls due", async () => {
    const soon = await newTruck("INS-1", { inspectionDueOn: dateIn(10) });
    const later = await newTruck("INS-2", {
      inspectionDueOn: dateIn(200),
      registrationExpiresOn: dateIn(300),
    });
    const regSoon = await newTrailer("INS-T1", { registrationExpiresOn: dateIn(5) });
    expect(soon.inspectionDueOn).toBe(dateIn(10));
    const due = await ok(send(owner, "GET", `/v1/trucks?complianceDueBy=${dateIn(30)}`));
    expect(ids(due)).toContain(soon.id);
    expect(ids(due)).not.toContain(later.id);
    const trailers = await ok(send(owner, "GET", `/v1/trailers?complianceDueBy=${dateIn(30)}`));
    expect(ids(trailers)).toEqual([regSoon.id]);
    const cleared = await ok(send(owner, "PATCH", `/v1/trucks/${soon.id}`, { inspectionDueOn: null }));
    expect(cleared.inspectionDueOn).toBeNull();
  });
});

describe("where a trailer was dropped", () => {
  it("records the facility of a drop, shows it until hooked again, and finds trailers there", async () => {
    const truck = await newTruck("DROP-1");
    const other = await newTruck("DROP-2");
    const a = await newTrailer("DROP-T1");
    const b = await newTrailer("DROP-T2");
    await ok(hook(truck, [a.id, b.id]));

    await ok(hook(truck, [a.id], { dropFacilityId: yard.id }));
    const dropped = await ok(send(owner, "GET", `/v1/trailers/${b.id}`));
    expect(dropped).toMatchObject({ truckId: null, droppedFacilityId: yard.id });
    expect(typeof dropped.droppedAt).toBe("string");
    expect(ids(await ok(send(owner, "GET", `/v1/trailers?droppedFacilityId=${yard.id}`)))).toEqual([b.id]);

    // Moving a trailer to another truck is not a drop: no facility recorded.
    await ok(hook(other, [a.id], { dropFacilityId: yard.id }));
    const [moved] = await t.db
      .select()
      .from(trailerHitch)
      .where(and(eq(trailerHitch.trailerId, a.id), eq(trailerHitch.truckId, truck.id)));
    expect(moved?.droppedFacilityId).toBeNull();

    // Hooked again: no longer at the yard.
    await ok(hook(truck, [b.id]));
    expect(await ok(send(owner, "GET", `/v1/trailers/${b.id}`))).toMatchObject({
      truckId: truck.id,
      droppedAt: null,
      droppedFacilityId: null,
    });
    expect(ids(await ok(send(owner, "GET", `/v1/trailers?droppedFacilityId=${yard.id}`)))).toEqual([]);
  });

  it("refuses a missing or archived drop facility", async () => {
    const truck = await newTruck("DROP-3");
    const c = await newTrailer("DROP-T3");
    await ok(hook(truck, [c.id]));
    await refused(
      hook(truck, [], { dropFacilityId: "01900000-0000-7000-8000-000000000000" }),
      409,
      "facility-unavailable",
    );
    const closed = await ok(
      send(owner, "POST", "/v1/facilities", {
        name: "Closed lot",
        address: { line1: "2 Main St", city: "Memphis", state: "TN" },
        timezone: "America/Chicago",
      }),
      201,
    );
    await ok(send(owner, "PATCH", `/v1/facilities/${closed.id}`, { archived: true }));
    await refused(hook(truck, [], { dropFacilityId: closed.id }), 409, "facility-unavailable");
  });
});

describe("backdated roster changes", () => {
  it("seats a driver from a time in the past, and credits that time to them", async () => {
    const truck = await newTruck("BACK-1");
    const d = await newDriver("Late Entry Lee");
    const twoDaysAgo = new Date(Date.now() - 2 * DAY);
    await ok(roster(truck, [d.id], { effectiveAt: twoDaysAgo.toISOString() }));
    const [seat] = await t.db
      .select()
      .from(truckSeat)
      .where(and(eq(truckSeat.driverId, d.id), isNull(truckSeat.unseatedAt)));
    expect(seat?.seatedAt.toISOString()).toBe(twoDaysAgo.toISOString());
    expect(await rosterAt(t.db, truck.id, new Date(Date.now() - DAY))).toEqual([d.id]);
    expect(await rosterAt(t.db, truck.id, new Date(Date.now() - 3 * DAY))).toEqual([]);
    const [event] = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, truck.id), eq(events.type, "truck.updated")));
    expect(event?.payload).toMatchObject({ effectiveAt: twoDaysAgo.toISOString() });
  });

  it("refuses a time more than 7 days back or in the future", async () => {
    const truck = await newTruck("BACK-2");
    const d = await newDriver("Too Late Tim");
    const eightDays = new Date(Date.now() - 8 * DAY).toISOString();
    await refused(roster(truck, [d.id], { effectiveAt: eightDays }), 400, "validation");
    const tomorrow = new Date(Date.now() + DAY).toISOString();
    await refused(roster(truck, [d.id], { effectiveAt: tomorrow }), 400, "validation");
    await refused(roster(truck, [d.id], { effectiveAt: "yesterday" }), 400, "validation");
  });

  it("refuses a time before the last recorded change to the truck or a driver named", async () => {
    const truck = await newTruck("BACK-3");
    const other = await newTruck("BACK-4");
    const d = await newDriver("Order Ollie");
    await ok(roster(truck, [d.id], { effectiveAt: new Date(Date.now() - DAY).toISOString() }));
    // Backdating past the seat just recorded would put them in two trucks at once.
    await refused(
      roster(other, [d.id], { effectiveAt: new Date(Date.now() - 2 * DAY).toISOString() }),
      409,
      "roster-history-conflict",
    );
    await refused(
      roster(truck, [], { effectiveAt: new Date(Date.now() - 2 * DAY).toISOString() }),
      409,
      "roster-history-conflict",
    );
    // After it is fine: the move ends the old seat at the same moment.
    const halfDay = new Date(Date.now() - DAY / 2);
    await ok(roster(other, [d.id], { effectiveAt: halfDay.toISOString() }));
    expect(await rosterAt(t.db, truck.id, new Date(Date.now() - DAY / 4))).toEqual([]);
    expect(await rosterAt(t.db, other.id, new Date(Date.now() - DAY / 4))).toEqual([d.id]);
  });

  it("backdates hooking and dropping trailers the same way", async () => {
    const truck = await newTruck("BACK-5");
    const tr = await newTrailer("BACK-T1");
    const threeDaysAgo = new Date(Date.now() - 3 * DAY);
    await ok(hook(truck, [tr.id], { effectiveAt: threeDaysAgo.toISOString() }));
    await refused(
      hook(truck, [], { effectiveAt: new Date(Date.now() - 4 * DAY).toISOString() }),
      409,
      "roster-history-conflict",
    );
    const yesterday = new Date(Date.now() - DAY);
    await ok(hook(truck, [], { effectiveAt: yesterday.toISOString(), dropFacilityId: yard.id }));
    expect(await ok(send(owner, "GET", `/v1/trailers/${tr.id}`))).toMatchObject({
      droppedAt: yesterday.toISOString(),
      droppedFacilityId: yard.id,
    });
  });
});

describe("billing and safety roles", () => {
  it("lets billing read loads and customers but not drivers or equipment", async () => {
    expect((await send(billing, "GET", "/v1/loads")).status).toBe(200);
    expect((await send(billing, "GET", "/v1/customers")).status).toBe(200);
    expect((await send(billing, "POST", "/v1/customers", { name: "Billed Co" })).status).toBe(201);
    expect((await send(billing, "GET", "/v1/drivers")).status).toBe(403);
    expect((await send(billing, "GET", "/v1/trucks")).status).toBe(403);
  });

  it("lets safety keep drivers and equipment but not loads or pay", async () => {
    const d = await ok(send(safety, "POST", "/v1/drivers", { name: "Safe Sam", hiredOn: "2026-01-05" }), 201);
    expect(d).not.toHaveProperty("payRates");
    await ok(send(safety, "PATCH", `/v1/drivers/${d.id}`, { terminatedOn: "2026-12-01" }));
    await ok(send(safety, "POST", "/v1/trucks", { unitNumber: "SAFE-1", inspectionDueOn: dateIn(90) }), 201);
    expect((await send(safety, "GET", "/v1/loads")).status).toBe(403);
    expect((await send(safety, "GET", "/v1/customers")).status).toBe(403);
    expect(
      (await send(safety, "PATCH", `/v1/drivers/${d.id}`, { payRates: { loadedRatePerMile: 1 } })).status,
    ).toBe(403);
  });

  it("leaves dispatchers able to set compliance dates", async () => {
    await ok(
      send(dispatcher, "POST", "/v1/trucks", { unitNumber: "DISP-1", registrationExpiresOn: dateIn(60) }),
      201,
    );
  });
});
