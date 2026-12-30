import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events, position, principal } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Tolls plaza by plaza (docs/design/tolls.md): files taken in once, matched to
// vehicles, drivers and trips, checked against positions, and made into
// expenses, which stay the only money.

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Charge = Rec & { flags: string[]; amount: number };

let t: TestApp;
let owner: H;
let billing: H;
let driverUser: H;
let dan: Rec;
let olga: Rec; // an owner-operator
let dans: { truck: Rec; trip: Rec };
let olgas: { truck: Rec; trip: Rec };
let account: Rec;
let actor: string;
let customerId: string;
let places: string[];
let n = 0;

const send = (h: H, method: string, path: string, body?: unknown) =>
  t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
async function ok<T = Rec>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (r.status === 204 ? {} : await r.json()) as T;
}
async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  const body = (await r.json()) as { type: string } & Record<string, unknown>;
  expect(body.type).toBe(`https://olliefms.org/problems/${slug}`);
  return body;
}

async function onTheRoad(driverId: string) {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `T-${n}` }), 201);
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driverId] }));
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: places[0], appointmentStart: "2026-12-01T08:00" },
        { type: "delivery", facilityId: places[1], appointmentStart: "2026-12-02T09:00" },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
  const trip = await ok(
    send(owner, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
  return { truck, trip };
}

const tag = (number: string, vehicles: unknown[], accountId = account.id) =>
  ok(send(owner, "POST", "/v1/tolls/tags", { accountId, number, vehicles }), 201);
const bring = (lines: unknown[], more: object = {}, accountId = account.id) =>
  ok(send(owner, "POST", `/v1/tolls/accounts/${accountId}/imports`, { lines, ...more }), 201);
const charges = async (query: string, h = owner) =>
  (await ok<{ items: Charge[] }>(send(h, "GET", `/v1/tolls/charges?${query}`))).items;
const book = (body: object) =>
  ok<{ groups: Rec[]; amount: number; left: Record<string, number> }>(
    send(owner, "POST", "/v1/tolls/book", body),
  );
const minutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

beforeAll(async () => {
  t = await testApp();
  for (const [name, role] of [
    ["toll-owner", "owner"],
    ["toll-billing", "billing"],
    ["toll-driver", "driver"],
  ] as const) {
    await createUser(t, { username: name, password: PASSWORD, roles: [role] });
  }
  owner = (await accessTokenFor(t, "toll-owner")).headers;
  billing = (await accessTokenFor(t, "toll-billing")).headers;
  const idOfUser = async (username: string) =>
    (await t.db.select({ id: principal.id }).from(principal).where(eq(principal.username, username)))[0]
      ?.id as string;
  actor = await idOfUser("toll-owner");
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Toll Shipper" }), 201)).id;
  places = [];
  for (const name of ["Toll Pickup", "Toll Delivery"]) {
    const f = await ok(
      send(owner, "POST", "/v1/facilities", {
        name,
        address: { line1: "1 Main St", city: "Memphis", state: "TN" },
        lat: 35.1,
        lng: -90,
        timezone: "America/Chicago",
      }),
      201,
    );
    places.push(f.id);
  }
  dan = await ok(
    send(owner, "POST", "/v1/drivers", { name: "Dan Toll", principalId: await idOfUser("toll-driver") }),
    201,
  );
  olga = await ok(
    send(owner, "POST", "/v1/drivers", {
      name: "Olga Own",
      classification: "owner_operator",
    }),
    201,
  );
  driverUser = (await accessTokenFor(t, "toll-driver")).headers;
  dans = await onTheRoad(dan.id);
  olgas = await onTheRoad(olga.id);
  account = await ok(
    send(owner, "POST", "/v1/tolls/accounts", { name: "Bestpass", timezone: "America/New_York" }),
    201,
  );
}, 180_000);
afterAll(async () => {
  await t?.stop();
});

describe("tolls", () => {
  it("matches a file to trucks, drivers and trips, and books one expense a trip", async () => {
    await tag("0041 0000 01", [{ truckId: dans.truck.id }]);
    await tag("0041000002", [{ truckId: olgas.truck.id }]);
    const lines = [
      { amount: 12.5, occurredAt: minutes(1), agency: "PTC", exitPlaza: "Carlisle", tagNumber: "41000001" },
      { amount: 7.25, occurredAt: minutes(40), agency: "PTC", exitPlaza: "Bedford", tagNumber: "0041000001" },
      { amount: 30, occurredAt: minutes(2), agency: "ISTHA", exitPlaza: "Plaza 9", tagNumber: "0041000002" },
      { amount: 5, occurredAt: minutes(3), agency: "PTC", exitPlaza: "Carlisle", tagNumber: "99999999" },
    ];
    const first = await bring(lines, { amountDue: 54.75, statementNumber: "S-1" });
    expect(first).toMatchObject({ added: 4, known: 0, total: 54.75, amountDue: 54.75 });
    // The same file again adds nothing.
    expect(await bring(lines)).toMatchObject({ added: 0, known: 4 });

    const mine = await charges(`truckId=${dans.truck.id}`);
    expect(mine).toHaveLength(2);
    for (const c of mine) {
      expect(c).toMatchObject({
        driverId: dan.id,
        tripId: dans.trip.id,
        matchedBy: "tag",
        flags: [],
        expenseId: null,
      });
    }
    expect(await charges("status=unmatched")).toHaveLength(1);

    const trial = await book({ dryRun: true });
    expect(trial).toMatchObject({ amount: 49.75, left: { unmatched: 1, toCheck: 0, disputed: 0 } });
    expect(trial.groups.every((g) => g.expenseId === null)).toBe(true);
    expect((await ok<{ items: Rec[] }>(send(owner, "GET", "/v1/expenses"))).items).toHaveLength(0);

    const made = await book({});
    expect(made.groups).toHaveLength(2);
    const dansGroup = made.groups.find((g) => g.tripId === dans.trip.id) as Rec;
    const e = await ok(send(owner, "GET", `/v1/expenses/${dansGroup.expenseId}`));
    expect(e).toMatchObject({
      category: "toll",
      status: "submitted",
      amount: 19.75,
      paidBy: "company",
      chargeTo: "fleet",
      driverId: dan.id,
      truckId: dans.truck.id,
      tripId: dans.trip.id,
      vendor: "Bestpass",
    });
    expect(await charges(`expenseId=${e.id}`)).toHaveLength(2);
    expect((await book({})).groups).toHaveLength(0);
    expect((await ok(send(owner, "GET", `/v1/trips/${dans.trip.id}`))).id).toBe(dans.trip.id);

    // An owner-operator's are charged back, and the plazas are the paper for it.
    const olgasGroup = made.groups.find((g) => g.tripId === olgas.trip.id) as Rec;
    const reviewed = await ok(
      send(owner, "POST", `/v1/expenses/${olgasGroup.expenseId}/review`, { decision: "approve" }),
    );
    expect(reviewed).toMatchObject({ chargeTo: "driver", payEffect: { kind: "deduct", amount: 30 } });

    // What the tolls decide can't be changed on the expense.
    for (const patch of [{ amount: 1 }, { category: "parking" }, { tripId: null }, { driverId: olga.id }]) {
      await refused(send(owner, "PATCH", `/v1/expenses/${e.id}`, patch), 409, "expense-state");
    }
    await ok(send(owner, "PATCH", `/v1/expenses/${e.id}`, { notes: "checked", chargeTo: "driver" }));
    const [one] = await charges(`expenseId=${e.id}`);
    await refused(
      send(owner, "PATCH", `/v1/tolls/charges/${one?.id}`, { truckId: olgas.truck.id }),
      409,
      "toll-state",
    );
    await refused(send(owner, "DELETE", `/v1/tolls/imports/${first.id}`), 409, "toll-state");

    // Deleting the expense frees them, and so does voiding one.
    await ok(send(owner, "DELETE", `/v1/expenses/${e.id}`), 204);
    await ok(send(owner, "POST", `/v1/expenses/${olgasGroup.expenseId}/void`, { reason: "again" }));
    expect(await charges("status=open")).toHaveLength(4);
    expect((await book({})).amount).toBe(49.75);
  });

  it("matches again when a tag is entered or moved, and follows it through time", async () => {
    const old = await charges("status=unmatched");
    const made = await tag("99999999", [
      { truckId: olgas.truck.id, until: minutes(-600) },
      { truckId: dans.truck.id, from: minutes(-600) },
    ]);
    const [now] = await charges(`q=${old[0]?.tagNumber}`);
    expect(now).toMatchObject({ truckId: dans.truck.id, tripId: dans.trip.id });
    await ok(send(owner, "PATCH", `/v1/tolls/tags/${made.id}`, { vehicles: [{ truckId: olgas.truck.id }] }));
    expect((await charges("q=99999999"))[0]).toMatchObject({ truckId: olgas.truck.id });
    await refused(
      send(owner, "POST", "/v1/tolls/tags", { accountId: account.id, number: "99-99 99-99" }),
      409,
      "toll-tag-taken",
    );
    await refused(
      send(owner, "PATCH", `/v1/tolls/tags/${made.id}`, {
        vehicles: [{ truckId: olgas.truck.id }, { truckId: dans.truck.id, from: minutes(-5) }],
      }),
      400,
      "validation",
    );
    await ok(send(owner, "DELETE", `/v1/tolls/tags/${made.id}`), 204);
    expect(await charges("status=unmatched")).toHaveLength(1);
  });

  it("names a plate, a unit number and a trailer's truck", async () => {
    await ok(send(owner, "PATCH", `/v1/trucks/${dans.truck.id}`, { plate: "77K 1234", plateState: "TN" }));
    const trailer = await ok(
      send(owner, "POST", "/v1/trailers", { unitNumber: "TR-1", type: "dry_van" }),
      201,
    );
    await ok(send(owner, "PUT", `/v1/trucks/${olgas.truck.id}/trailers`, { trailerIds: [trailer.id] }));
    await tag("77700001", [{ trailerId: trailer.id }]);
    const file = await bring([
      { amount: 3, occurredAt: minutes(60), exitPlaza: "P1", plate: "77k1234", plateState: "tn" },
      { amount: 4, occurredAt: minutes(61), exitPlaza: "P2", unitNumber: String(olgas.truck.unitNumber) },
      { amount: 6, occurredAt: minutes(62), exitPlaza: "P3", tagNumber: "77700001" },
      { amount: 8, occurredAt: minutes(63), exitPlaza: "P4", plate: "77K1234", plateState: "NY" },
      {
        amount: 9,
        occurredAt: minutes(64),
        exitPlaza: "P5",
        tagNumber: "41000001",
        unitNumber: String(olgas.truck.unitNumber),
      },
    ]);
    const by = Object.fromEntries((await charges(`importId=${file.id}`)).map((c) => [c.exitPlaza, c]));
    expect(by.P1).toMatchObject({ truckId: dans.truck.id, matchedBy: "plate", flags: ["billed_by_plate"] });
    expect(by.P2).toMatchObject({ truckId: olgas.truck.id, matchedBy: "unit", tripId: olgas.trip.id });
    expect(by.P3).toMatchObject({ truckId: olgas.truck.id, trailerId: trailer.id, driverId: olga.id });
    expect(by.P4).toMatchObject({ truckId: null, matchedBy: null });
    expect(by.P5).toMatchObject({ truckId: dans.truck.id, flags: ["wrong_vehicle"] });

    // Left out until someone has looked; naming the truck settles it.
    const trial = await book({ importId: file.id, dryRun: true });
    expect(trial.left).toMatchObject({ unmatched: 1, toCheck: 1 });
    const named = await ok(send(owner, "PATCH", `/v1/tolls/charges/${by.P5?.id}`, { driverId: olga.id }));
    expect(named).toMatchObject({ driverId: olga.id, flags: ["wrong_vehicle"] });
    const fixed = await ok(
      send(owner, "PATCH", `/v1/tolls/charges/${by.P5?.id}`, { truckId: olgas.truck.id }),
    );
    expect(fixed).toMatchObject({ tripId: olgas.trip.id, driverId: olga.id, matchedBy: "person", flags: [] });
    await ok(send(owner, "POST", "/v1/tolls/match", {}));
    expect(
      (await charges(`importId=${file.id}&truckId=${olgas.truck.id}`)).map((c) => c.exitPlaza),
    ).toContain("P5");
    const undone = await ok(send(owner, "PATCH", `/v1/tolls/charges/${by.P5?.id}`, { rematch: true }));
    expect(undone).toMatchObject({ truckId: dans.truck.id, matchedBy: "tag" });

    // Disputed ones wait; one said to be right goes on.
    await ok(
      send(owner, "PATCH", `/v1/tolls/charges/${by.P5?.id}`, { review: "ok", reviewNote: "borrowed" }),
    );
    await ok(send(owner, "PATCH", `/v1/tolls/charges/${by.P1?.id}`, { review: "disputed" }));
    const next = await book({ importId: file.id, dryRun: true });
    expect(next.left).toEqual({ unmatched: 1, toCheck: 0, disputed: 1, credits: 0 });
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${file.id}`), 204);
    expect(await charges(`importId=${file.id}`)).toHaveLength(0);
  });

  it("holds tolls against where the truck was, and against each other", async () => {
    const { truck } = await onTheRoad(
      (await ok(send(owner, "POST", "/v1/drivers", { name: "Pat Still" }), 201)).id,
    );
    const moving = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: "MOVES" }), 201);
    await tag("55500001", [{ truckId: truck.id }]);
    await tag("55500002", [{ truckId: moving.id }]);
    const at = Date.now();
    const points = Array.from({ length: 13 }, (_, i) => new Date(at + (i - 6) * 30 * 60_000));
    await t.db.insert(position).values([
      ...points.map((recordedAt) => ({
        truckId: truck.id,
        recordedAt,
        lat: 35.1,
        lng: -90,
        source: "device" as const,
        reportedBy: actor,
      })),
      ...points.map((recordedAt, i) => ({
        truckId: moving.id,
        recordedAt,
        lat: 40 + i * 0.3,
        lng: -80,
        source: "device" as const,
        reportedBy: actor,
      })),
    ]);
    const when = new Date(at).toISOString();
    const later = new Date(at + 4 * 60_000).toISOString();
    const file = await bring([
      { amount: 3, occurredAt: when, exitPlaza: "Still", tagNumber: "55500001" },
      { amount: 3, occurredAt: when, exitPlaza: "Near", tagNumber: "55500002", lat: 41.8, lng: -80 },
      { amount: 3, occurredAt: when, exitPlaza: "Far", tagNumber: "55500002", lat: 30, lng: -95 },
      { amount: 3, occurredAt: when, exitPlaza: "Moving", tagNumber: "55500002" },
      { amount: 4, occurredAt: when, exitPlaza: "Twice", tagNumber: "55500002" },
      { amount: 4, occurredAt: later, exitPlaza: "Twice", tagNumber: "55500002" },
    ]);
    const all = await charges(`importId=${file.id}`);
    const flags = (plaza: string) =>
      all.filter((c) => c.exitPlaza === plaza).map((c) => [c.flags, c.confirmed]);
    expect(flags("Still")).toEqual([[["truck_parked"], false]]);
    expect(flags("Near")).toEqual([[[], true]]);
    expect(flags("Far")).toEqual([[["truck_elsewhere"], false]]);
    expect(flags("Moving")).toEqual([[[], false]]);
    expect(
      flags("Twice")
        .map(([f]) => f)
        .sort(),
    ).toEqual([[], ["duplicate"]]);
    expect(await charges(`importId=${file.id}&status=to_check`)).toHaveLength(3);
    expect(await charges("flag=truck_parked")).toHaveLength(1);
    // Positions are pruned in time; what they said stays.
    await t.db.delete(position).where(eq(position.truckId, truck.id));
    await ok(send(owner, "POST", "/v1/tolls/match", {}));
    expect(await charges("flag=truck_parked")).toHaveLength(1);
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${file.id}`), 204);
  });

  it("lists each waiting toll once, as booking counts them", async () => {
    const twice = (exitPlaza: string, tagNumber: string) => [
      { amount: 5, occurredAt: minutes(200), exitPlaza, tagNumber },
      { amount: 5, occurredAt: minutes(203), exitPlaza, tagNumber },
    ];
    const file = await bring([
      { amount: 2, occurredAt: minutes(200), exitPlaza: "Account fee", kind: "fee" },
      { amount: 2, occurredAt: minutes(200), exitPlaza: "Lost tag", kind: "fee", tagNumber: "98900002" },
      ...twice("Nobody", "98900001"),
      ...twice("Known", "41000001"),
      { amount: 7, occurredAt: minutes(210), exitPlaza: "Argued", tagNumber: "98900001" },
    ]);
    const argued = (await charges(`importId=${file.id}`)).find((c) => c.exitPlaza === "Argued");
    await ok(send(owner, "PATCH", `/v1/tolls/charges/${argued?.id}`, { review: "disputed" }));
    const listed = async (status: string) => await charges(`importId=${file.id}&status=${status}`);
    expect(await listed("unmatched")).toHaveLength(3);
    expect((await listed("to_check")).map((c) => c.exitPlaza)).toEqual(["Known"]);
    expect(await listed("disputed")).toHaveLength(1);
    const trial = await book({ importId: file.id, dryRun: true });
    expect(trial.left).toEqual({ unmatched: 3, toCheck: 1, disputed: 1, credits: 0 });
    const again = await ok(send(owner, "POST", "/v1/tolls/match", {}));
    expect(again.unmatched).toBe((await charges("status=unmatched")).length);
    expect(again.toCheck).toBe((await charges("status=to_check")).length);
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${file.id}`), 204);
  });

  it("puts tolls under a sum entered before, and won't count it twice", async () => {
    const sum = await ok(
      send(owner, "POST", "/v1/expenses", {
        category: "toll",
        amount: 21,
        paidBy: "company",
        tripId: dans.trip.id,
        approve: {},
      }),
      201,
    );
    const file = await bring([
      { amount: 10, occurredAt: minutes(90), exitPlaza: "U1", tagNumber: "41000001" },
      { amount: 11, occurredAt: minutes(95), exitPlaza: "U2", tagNumber: "41000001" },
    ]);
    const trial = await book({ importId: file.id, dryRun: true });
    expect(trial.amount).toBe(21);
    expect((trial.groups[0]?.chargeIds as string[] | undefined)?.toSorted()).toEqual(
      (await charges(`importId=${file.id}`)).map((c) => c.id as string).toSorted(),
    );
    const other = await refused(
      send(owner, "POST", "/v1/tolls/book", { importId: file.id, expectedAmount: 20.99 }),
      409,
      "toll-state",
    );
    expect(other).toMatchObject({ amount: 21 });
    expect(other.expenseIds).toBeUndefined();
    const stopped = await refused(
      send(owner, "POST", "/v1/tolls/book", { importId: file.id, expectedAmount: 21 }),
      409,
      "toll-state",
    );
    expect(stopped.expenseIds).toEqual([sum.id]);
    const [u] = await charges(`importId=${file.id}`);
    await refused(
      send(owner, "PUT", `/v1/tolls/expenses/${sum.id}`, { chargeIds: [u?.id] }),
      409,
      "toll-state",
    );
    expect(await ok(send(owner, "PUT", `/v1/tolls/expenses/${sum.id}`, { importId: file.id }))).toEqual({
      expenseId: sum.id,
      charges: 2,
      amount: 21,
    });
    expect(await ok(send(owner, "GET", `/v1/expenses/${sum.id}`))).toMatchObject({
      status: "approved",
      amount: 21,
    });
    await refused(send(owner, "PATCH", `/v1/expenses/${sum.id}`, { amount: 22 }), 409, "expense-state");
    expect((await book({ importId: file.id })).groups).toHaveLength(0);
    await ok(send(owner, "DELETE", `/v1/tolls/expenses/${sum.id}`), 204);
    expect((await book({ importId: file.id, evenIfEntered: true })).amount).toBe(21);
    const [made] = await charges(`importId=${file.id}`);
    await refused(send(owner, "DELETE", `/v1/tolls/expenses/${made?.expenseId}`), 409, "toll-state");
  });

  it("takes in CSV, remembers its columns, changes amounts and keeps payments apart", async () => {
    const other = await ok(send(owner, "POST", "/v1/tolls/accounts", { name: "E-ZPass NY" }), 201);
    const path = `/v1/tolls/accounts/${other.id}`;
    const format = { columns: { date: "Wann", amount: "Wieviel", tag: "Wer", id: "Nr", type: "Was" } };
    const csv = (amount: string) =>
      `Nr,Wann,Wer,Was,Wieviel\nT-1,12/01/2026 10:00,88800001,Toll,${amount}\nT-2,12/02/2026,,Replenishment,100\n`;
    await refused(send(owner, "POST", `${path}/import-preview`, { csv: csv("5.00") }), 400, "validation");
    expect(
      await ok(send(owner, "POST", `${path}/import-preview`, { csv: csv("5.00"), format })),
    ).toMatchObject({
      added: 1,
      payments: 1,
      total: 5,
      from: "2026-12-01",
    });
    await ok(send(owner, "POST", `${path}/imports`, { csv: csv("5.00"), format }), 201);
    expect(await ok(send(owner, "POST", `${path}/imports`, { csv: csv("4.50") }), 201)).toMatchObject({
      added: 0,
      known: 1,
      changed: 1,
      payments: 0,
    });
    await ok(
      send(owner, "POST", `${path}/payments`, { paidOn: "2026-12-05", amount: 50, reference: "N-7" }),
      201,
    );
    await refused(
      send(owner, "POST", `${path}/payments`, { paidOn: "2026-12-05", amount: 50, reference: "N-7" }),
      409,
      "toll-state",
    );
    const { items } = await ok<{ items: Rec[] }>(send(owner, "GET", "/v1/tolls/accounts"));
    expect(items.find((a) => a.id === other.id)).toMatchObject({ charged: 4.5, paidIn: 150, balance: 145.5 });
    await refused(send(owner, "POST", "/v1/tolls/accounts", { name: "e-zpass ny" }), 409, "name-taken");
    await refused(
      send(owner, "POST", `${path}/imports`, { lines: [{ amount: 1, occurredOn: "2099-01-01" }] }),
      400,
      "validation",
    );
    await expectPages(t.app, owner, `${path}/payments`);
  });

  it("knows a file again after the account's clock was put right", async () => {
    const zoned = await ok(
      send(owner, "POST", "/v1/tolls/accounts", { name: "Clock", timezone: "America/New_York" }),
      201,
    );
    const path = `/v1/tolls/accounts/${zoned.id}`;
    const csv = "Date,Tag,Exit Plaza,Amount\n12/01/2026 10:00,88800009,C1,5.00\n";
    await ok(send(owner, "POST", `${path}/imports`, { csv }), 201);
    await ok(send(owner, "PATCH", path, { timezone: "America/Chicago" }));
    expect(
      await ok(
        send(owner, "POST", `${path}/imports`, { csv: `${csv}12/02/2026 10:00,88800009,C1,5.00\n` }),
        201,
      ),
    ).toMatchObject({ added: 1, known: 1 });
    expect((await charges(`accountId=${zoned.id}`)).map((c) => c.occurredAt)).toEqual([
      "2026-12-02T16:00:00.000Z",
      "2026-12-01T15:00:00.000Z",
    ]);
  });

  it("knows the same tolls and payments from files with and without offsets", async () => {
    const both = await ok(
      send(owner, "POST", "/v1/tolls/accounts", { name: "Both kinds", timezone: "America/New_York" }),
      201,
    );
    const path = `/v1/tolls/accounts/${both.id}`;
    const csv = (rows: Array<[string, string]>) =>
      ["Date,Tag,Type,Amount", ...rows.map(([d, rest]) => `${d},${rest}`)].join("\n");
    const load = (text: string) => ok(send(owner, "POST", `${path}/imports`, { csv: text }), 201);
    const [toll, fee, paid] = ["88800010,Toll,5.00", ",Service fee,1.00", ",Replenishment,100"];
    const exact = "2026-12-02T04:30:00+00:00";
    const offsets = csv([
      [exact, toll as string],
      [exact, toll as string],
      [exact, fee as string],
      [exact, paid as string],
    ]);
    expect(await load(offsets)).toMatchObject({ added: 3, payments: 1 });
    await ok(send(owner, "PATCH", path, { timezone: "America/Chicago" }));
    expect(await load(offsets)).toMatchObject({ added: 0, known: 3 });
    await ok(send(owner, "PATCH", path, { timezone: "America/New_York" }));
    const wall = "12/01/2026 23:30";
    // Three alike in the one, two in the other: the third is new.
    expect(
      await load(
        csv([
          [wall, toll as string],
          [wall, toll as string],
          [wall, toll as string],
          [wall, fee as string],
          [wall, paid as string],
        ]),
      ),
    ).toMatchObject({ added: 1, known: 3, payments: 0 });
    // The next morning's is the same day by UTC, and another payment.
    expect(await load(csv([["2026-12-02T15:00:00+00:00", paid as string]]))).toMatchObject({ payments: 1 });
    await refused(
      send(owner, "POST", `${path}/payments`, { paidOn: "2026-12-01", amount: 100 }),
      409,
      "toll-state",
    );
  });

  it("finds a crossing billed by tag and by plate, and looks again at what changed since", async () => {
    await ok(send(owner, "PATCH", `/v1/trucks/${olgas.truck.id}`, { plate: "88Z 9999", plateState: "TN" }));
    const file = await bring([
      { amount: 60, occurredAt: minutes(200), exitPlaza: "D1", tagNumber: "0041000002" },
      { amount: 60, occurredAt: minutes(201), exitPlaza: "D1", plate: "88Z9999", plateState: "TN" },
      {
        amount: 5,
        occurredAt: minutes(210),
        exitPlaza: "D2",
        tagNumber: "0041000002",
        reference: "TX-900001",
      },
    ]);
    const twin = (await charges(`importId=${file.id}&flag=duplicate`))[0];
    expect(twin).toMatchObject({ truckId: olgas.truck.id, plate: "88Z9999" });
    expect((await book({ importId: file.id, dryRun: true })).left.toCheck).toBe(1);

    // Found right as it stood; with another amount, or another truck, no longer.
    const [d2] = await charges(`importId=${file.id}&q=D2`);
    await ok(send(owner, "PATCH", `/v1/tolls/charges/${d2?.id}`, { review: "ok" }));
    const wrong = await bring([
      {
        amount: 500,
        occurredAt: d2?.occurredAt,
        exitPlaza: "D2",
        tagNumber: "0041000002",
        reference: "TX-900001",
      },
    ]);
    expect(wrong).toMatchObject({ added: 0, changed: 1 });
    expect((await charges(`q=D2`))[0]).toMatchObject({ amount: 500, review: null });
    await ok(send(owner, "PATCH", `/v1/tolls/charges/${twin?.id}`, { review: "ok" }));
    await ok(send(owner, "PATCH", `/v1/tolls/charges/${twin?.id}`, { truckId: dans.truck.id }));
    expect((await charges("q=88Z9999"))[0]).toMatchObject({ driverId: dan.id, review: null });

    // Taken back out, the file puts the amount back.
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${wrong.id}`), 204);
    expect((await charges("q=D2"))[0]).toMatchObject({ amount: 5 });
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${file.id}`), 204);
  });

  it("gives a toll with only a day to nobody when the truck changed hands that day", async () => {
    // Today by the account's clock.
    const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const file = await bring([{ amount: 4, occurredOn: day, exitPlaza: "Day", tagNumber: "41000001" }]);
    // The truck was only taken today.
    expect((await charges(`importId=${file.id}`))[0]).toMatchObject({
      truckId: dans.truck.id,
      driverId: null,
      tripId: null,
    });
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${file.id}`), 204);
  });

  it("knows a trip's truck and driver only since its last change under way", async () => {
    const eve = await ok(send(owner, "POST", "/v1/drivers", { name: "Eve Swap" }), 201);
    const { truck, trip } = await onTheRoad(eve.id);
    const spare = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: "SPARE" }), 201);
    await t.db.execute(
      sql`update trip set dispatched_at = now() - interval '10 hours' where id = ${trip.id}`,
    );
    await t.db.execute(
      sql`update truck_seat set seated_at = now() - interval '2 days' where truck_id = ${truck.id}`,
    );
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, { truckId: spare.id }));
    await tag("66600001", [{ truckId: truck.id }]);
    await tag("66600002", [{ truckId: spare.id }]);
    const file = await bring([
      { amount: 1, occurredAt: minutes(-300), exitPlaza: "W1", tagNumber: "66600001" },
      { amount: 1, occurredAt: minutes(-300), exitPlaza: "W2", tagNumber: "66600002" },
      { amount: 1, occurredAt: minutes(5), exitPlaza: "W3", tagNumber: "66600002" },
    ]);
    const by = Object.fromEntries((await charges(`importId=${file.id}`)).map((c) => [c.exitPlaza, c]));
    expect(by.W1).toMatchObject({ driverId: eve.id, tripId: null });
    expect(by.W2).toMatchObject({ driverId: null, tripId: null });
    expect(by.W3).toMatchObject({ tripId: trip.id });
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${file.id}`), 204);
  });

  it("takes money back off another expense of the same truck and driver", async () => {
    const file = await bring([
      { amount: -9, occurredAt: minutes(-30 * 24 * 60), exitPlaza: "C0", tagNumber: "41000001" },
      { amount: 20, occurredAt: minutes(300), exitPlaza: "C1", tagNumber: "41000001" },
    ]);
    const [credit] = await charges(`importId=${file.id}&q=C0`);
    await ok(send(owner, "PATCH", `/v1/tolls/charges/${credit?.id}`, { driverId: dan.id, tripId: null }));
    const trial = await book({ importId: file.id, dryRun: true, evenIfEntered: true });
    expect(trial).toMatchObject({ amount: 11, left: { credits: 0 } });
    expect(trial.groups).toHaveLength(1);
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${file.id}`), 204);
  });

  it("flags the open one when the same crossing is booked already", async () => {
    const late = await bring([
      { amount: 61, occurredAt: minutes(501), exitPlaza: "B1", plate: "99Q111", plateState: "TN" },
    ]);
    const first = await bring([
      { amount: 61, occurredAt: minutes(500), exitPlaza: "B1", tagNumber: "0041000002" },
    ]);
    const made = await book({ importId: first.id, evenIfEntered: true });
    await ok(send(owner, "PATCH", `/v1/trucks/${olgas.truck.id}`, { plate: "99Q 111", plateState: "TN" }));
    await ok(send(owner, "POST", "/v1/tolls/match", {}));
    const [open] = await charges(`importId=${late.id}`);
    expect(open?.truckId).toBe(olgas.truck.id);
    expect(open?.flags).toContain("duplicate");
    await ok(send(owner, "DELETE", `/v1/expenses/${made.groups[0]?.expenseId}`), 204);
    for (const f of [late, first]) await ok(send(owner, "DELETE", `/v1/tolls/imports/${f.id}`), 204);
  });

  it("keeps the refund of a disputed toll off good ones", async () => {
    const file = await bring([
      { amount: 30, occurredAt: minutes(600), exitPlaza: "R1", tagNumber: "0041000002" },
      { amount: 50, occurredAt: minutes(610), exitPlaza: "R2", tagNumber: "0041000002" },
      { amount: -30, occurredAt: minutes(620), exitPlaza: "R1", tagNumber: "0041000002" },
    ]);
    const bad = (await charges(`importId=${file.id}&q=R1`)).find((c) => c.amount === 30);
    await ok(send(owner, "PATCH", `/v1/tolls/charges/${bad?.id}`, { review: "disputed" }));
    const trial = () => book({ importId: file.id, dryRun: true });
    expect(await trial()).toMatchObject({ amount: 50, left: { credits: 1, disputed: 1 } });
    await ok(send(owner, "PATCH", `/v1/tolls/charges/${bad?.id}`, { review: "ok" }));
    expect(await trial()).toMatchObject({ amount: 50, left: { credits: 0, disputed: 0 } });
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${file.id}`), 204);
  });

  it("puts an amount back past files taken out in any order", async () => {
    const at = minutes(700);
    const file = (amount: number) =>
      bring([{ amount, occurredAt: at, exitPlaza: "U9", tagNumber: "0041000002", reference: "TX-900009" }]);
    const [one, two, three] = [await file(10), await file(100), await file(120)];
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${two.id}`), 204);
    expect((await charges("q=U9"))[0]?.amount).toBe(120);
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${three.id}`), 204);
    expect((await charges("q=U9"))[0]?.amount).toBe(10);
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${one.id}`), 204);
  });

  it("keeps the paper behind a deduction, and the payer", async () => {
    const sum = await ok(
      send(owner, "POST", "/v1/expenses", {
        category: "toll",
        amount: 17,
        paidBy: "company",
        driverId: olga.id,
      }),
      201,
    );
    const file = await bring([
      { amount: 17, occurredAt: minutes(400), exitPlaza: "K1", tagNumber: "0041000002" },
    ]);
    const [k] = await charges(`importId=${file.id}`);
    const under = () => send(owner, "PUT", `/v1/tolls/expenses/${sum.id}`, { chargeIds: [k?.id] });
    await ok(send(owner, "PATCH", `/v1/tolls/charges/${k?.id}`, { review: "disputed" }));
    await refused(under(), 409, "toll-state");
    await ok(send(owner, "PATCH", `/v1/tolls/charges/${k?.id}`, { review: null }));
    await ok(under());
    await refused(send(owner, "PATCH", `/v1/expenses/${sum.id}`, { paidBy: "driver" }), 409, "expense-state");
    expect(
      await ok(send(owner, "POST", `/v1/expenses/${sum.id}/review`, { decision: "approve" })),
    ).toMatchObject({ payEffect: { kind: "deduct", amount: 17 } });
    await refused(send(owner, "DELETE", `/v1/tolls/expenses/${sum.id}`), 409, "toll-state");
    await ok(send(owner, "POST", `/v1/expenses/${sum.id}/void`, { reason: "test" }));
    await ok(send(owner, "DELETE", `/v1/tolls/imports/${file.id}`), 204);
  });

  it("totals by plaza, and by truck", async () => {
    const totals = (groupBy: string) =>
      ok<{ groups: Rec[]; tolls: number; crossings: number; more: boolean }>(
        send(owner, "GET", `/v1/tolls/totals?from=2026-01-01&to=2027-01-31&groupBy=${groupBy}`),
      );
    const byPlaza = await totals("plaza");
    expect(byPlaza.groups[0]).toMatchObject({
      agency: "ISTHA",
      exitPlaza: "Plaza 9",
      crossings: 1,
      tolls: 30,
    });
    expect(byPlaza.groups.find((g) => g.exitPlaza === "Carlisle")).toMatchObject({
      crossings: 2,
      tolls: 17.5,
    });
    for (const by of ["agency", "truck", "trailer", "driver", "trip", "tag", "account", "month"]) {
      const one = await totals(by);
      expect(one.tolls, by).toBe(byPlaza.tolls);
      expect(one.groups.reduce((a, g) => a + (g.tolls as number), 0)).toBeCloseTo(byPlaza.tolls, 2);
    }
    await refused(send(owner, "GET", "/v1/tolls/totals?from=2024-01-01&to=2026-01-31"), 400, "validation");
  });

  it("shows a driver their own, and the office's view to the office only", async () => {
    const mine = await charges("limit=200", driverUser);
    expect(mine.length).toBeGreaterThan(0);
    for (const c of mine) {
      expect(c.driverId).toBe(dan.id);
      expect(c).not.toHaveProperty("flags");
      expect(c).not.toHaveProperty("review");
    }
    await refused(send(driverUser, "GET", "/v1/tolls/charges?status=to_check"), 400, "validation");
    for (const path of ["accounts", "tags", "imports", "totals?from=2026-01-01&to=2026-02-01"]) {
      await refused(send(driverUser, "GET", `/v1/tolls/${path}`), 403, "insufficient_scope");
    }
    await ok(send(billing, "GET", "/v1/tolls/accounts"));
    await refused(send(billing, "POST", "/v1/tolls/book", {}), 403, "insufficient_scope");
    for (const path of ["charges", "tags", "imports"]) await expectPages(t.app, owner, `/v1/tolls/${path}`);
    const kinds = await t.db
      .select({ type: events.type, n: sql<number>`count(*)::int` })
      .from(events)
      .where(sql`${events.type} like 'toll%'`)
      .groupBy(events.type);
    expect(kinds.map((k) => k.type).sort()).toEqual([
      "toll_account.attached",
      "toll_account.created",
      "toll_account.detached",
      "toll_account.import_undone",
      "toll_account.imported",
      "toll_account.paid_in",
      "toll_account.updated",
      "toll_charge.updated",
      "toll_tag.created",
      "toll_tag.deleted",
      "toll_tag.updated",
    ]);
  });
});
