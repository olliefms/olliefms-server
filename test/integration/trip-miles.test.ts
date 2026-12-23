import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { job, routeLeg, trip as tripTable } from "../../src/db/schema/index.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { highwayRouter } from "../../src/routing/highways.js";
import { ROUTE_JOB, routeHandler, routeIfNeeded, routeTickHandler } from "../../src/routing/job.js";
import type { Point } from "../../src/routing/legs.js";
import { RouterUnavailable, type TruckRouter } from "../../src/routing/router.js";
import { runInTenant } from "../../src/tenancy/context.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const HOUR = 3_600_000;

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Suggested = {
  loaded: number | null;
  deadhead: number | null;
  status: string;
  issues: string[];
  legs: Array<{ stopId: string; miles: number | null; loaded: boolean }>;
};
type TripRec = Rec & {
  loadedMiles: number | null;
  deadheadMiles: number | null;
  suggestedMiles?: Suggested | null;
  stops: Rec[];
  pay?: Array<{ loaded: { miles: number | null; amount: number | null } }>;
};

let t: TestApp;
let owner: H;
let driverUser: H;
let customerId: string;
let runner: JobRunner;
let n = 0;
// How far ahead the routing job's clock is.
let later = 0;

// The routing service: what it answers for a leg, and what it was asked.
const asked: Array<{ from: Point; to: Point; hazmat: boolean }> = [];
let answer: (from: Point, to: Point, hazmat: boolean) => number | null;
const router: TruckRouter = {
  provider: "valhalla",
  async route(from, to, hazmat) {
    asked.push({ from, to, hazmat });
    const miles = answer(from, to, hazmat);
    // Every road bends a little east.
    return miles === null
      ? null
      : { miles, line: [from, { lat: (from.lat + to.lat) / 2, lng: from.lng + 0.1 }, to] };
  },
};
const quiet = { log() {}, warn() {}, error() {} };

beforeAll(async () => {
  t = await testApp({ VALHALLA_URL: "http://valhalla.invalid:8002" });
  await createUser(t, { username: "mi-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "mi-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "mi-owner")).headers;
  driverUser = (await accessTokenFor(t, "mi-driver")).headers;
  await ok(
    send("POST", "/v1/terminals", { name: "Home", timezone: "America/Chicago", isDefault: true }),
    201,
  );
  customerId = (await ok(send("POST", "/v1/customers", { name: "Acme" }), 201)).id;
  runner = createJobRunner({
    db: t.db,
    handlers: [
      routeHandler(t.db, router, { now: () => Date.now() + later }),
      routeTickHandler(t.db, "valhalla"),
    ],
    log: quiet,
  });
});
afterAll(async () => {
  await t?.stop();
});
// Each test has only its own trips and loads to route.
beforeEach(async () => {
  await t.db.update(tripTable).set({ previousTripId: null });
  await t.db.execute(sql`delete from trip_stop`);
  await t.db.execute(sql`delete from load_stop`);
  await t.db.delete(routeLeg);
  await t.db.delete(job);
  asked.length = 0;
  // Three miles for each hundredth of a degree of latitude.
  answer = (from, to) => Math.abs(from.lat - to.lat) * 300;
});

function send(method: string, path: string, body?: unknown, h: H = owner) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function ok<T = Rec>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as T;
}
const place = async (lat: number | null) => {
  n += 1;
  return (
    await ok(
      send("POST", "/v1/facilities", {
        name: `Place ${n}`,
        address: { line1: `${n} Main St`, city: "Dallas", state: "TX" },
        timezone: "America/Chicago",
        ...(lat === null ? {} : { lat, lng: -96.8 }),
      }),
      201,
    )
  ).id;
};
const ahead = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const loadOf = async (from: string, to: string, extra: object = {}) => {
  const load = await ok<{ stops: Rec[] }>(
    send("POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: from, appointmentStart: ahead(2) },
        { type: "delivery", facilityId: to, appointmentStart: ahead(40) },
      ],
      ...extra,
    }),
    201,
  );
  return load.stops.map((s) => ({ loadStopId: s.id }));
};
const newTrip = (stops: object[], extra: object = {}) =>
  ok<TripRec>(send("POST", "/v1/trips", { stops, ...extra }), 201);
const read = (id: string, h: H = owner) => ok<TripRec>(send("GET", `/v1/trips/${id}`, undefined, h));
const route = async () => {
  while (await runner.runOnce("routing")) {}
};

describe("suggested trip miles", () => {
  it("are worked out in the background, split by whether freight is aboard, and never entered", async () => {
    const [yard, a, b, c] = [await place(32), await place(32.1), await place(33.1), await place(33.3)];
    const before = await newTrip([
      { kind: "terminal", facilityId: a },
      { kind: "terminal", facilityId: yard },
    ]);
    const made = await newTrip([...(await loadOf(a, b)), { kind: "terminal", facilityId: c }], {
      previousTripId: before.id,
    });
    expect(made.suggestedMiles).toMatchObject({ loaded: null, deadhead: null, status: "pending" });
    await route();
    const got = await read(made.id);
    expect(got.suggestedMiles).toEqual({
      loaded: 300,
      deadhead: 90,
      status: "ready",
      issues: [],
      legs: [
        { stopId: got.stops[0]?.id, miles: 30, loaded: false },
        { stopId: got.stops[1]?.id, miles: 300, loaded: true },
        { stopId: got.stops[2]?.id, miles: 60, loaded: false },
      ],
    });
    expect(got).toMatchObject({ loadedMiles: null, deadheadMiles: null });
    const list = await ok<{ items: TripRec[] }>(send("GET", "/v1/trips?limit=100"));
    expect(list.items.find((i) => i.id === made.id)?.suggestedMiles).toEqual(got.suggestedMiles);

    // Entered miles stand, whatever the route says.
    const kept = await ok<TripRec>(send("PATCH", `/v1/trips/${made.id}`, { loadedMiles: 312.5 }));
    expect(kept).toMatchObject({ loadedMiles: 312.5, suggestedMiles: { loaded: 300 } });
  });

  it("ask once for a road many trips drive, and nothing for a stop at the same place", async () => {
    const [a, b] = [await place(32), await place(33)];
    await newTrip(await loadOf(a, b));
    await newTrip(await loadOf(a, b));
    const twice = await newTrip([
      { kind: "terminal", facilityId: a },
      { kind: "fuel", facilityId: a },
    ]);
    await route();
    expect(asked).toHaveLength(1);
    expect((await read(twice.id)).suggestedMiles).toMatchObject({
      loaded: 0,
      deadhead: null,
      status: "incomplete",
      issues: ["no_previous_trip"],
    });
  });

  it("route hazardous freight as such, only while it is aboard", async () => {
    const [a, b, c] = [await place(32), await place(33), await place(34)];
    await newTrip([...(await loadOf(a, b, { hazmat: true })), { kind: "terminal", facilityId: c }]);
    await route();
    expect(asked.map((x) => [x.to.lat, x.hazmat]).sort()).toEqual([
      [33, true],
      [34, false],
    ]);
  });

  it("follow stops skipped and facilities moved, which the tick notices", async () => {
    const [a, b, c] = [await place(32), await place(33), await place(34)];
    const made = await newTrip([
      ...(await loadOf(a, c)).slice(0, 1),
      { kind: "fuel", facilityId: b },
      { kind: "terminal", facilityId: c },
    ]);
    await route();
    expect((await read(made.id)).suggestedMiles?.loaded).toBe(600);
    await ok(send("PUT", `/v1/trips/${made.id}/cancellation`, { reason: "weather" }));
    await ok(send("DELETE", `/v1/trips/${made.id}/cancellation`));
    await ok(send("PATCH", `/v1/facilities/${c}`, { lat: 35, lng: -96.8 }));
    expect((await read(made.id)).suggestedMiles).toMatchObject({ loaded: null, status: "pending" });
    const queued = () => t.db.select().from(job).where(eq(job.kind, ROUTE_JOB));
    expect(await queued()).toHaveLength(0);
    await routeIfNeeded(t.db, "valhalla");
    expect(await queued()).toHaveLength(1);
    await route();
    expect((await read(made.id)).suggestedMiles?.loaded).toBe(900);
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);
  });

  it("say when a facility has no coordinates or no road joins two stops", async () => {
    const [a, b, nowhere] = [await place(32), await place(33), await place(null)];
    const lost = await newTrip(await loadOf(a, nowhere));
    expect(lost.suggestedMiles).toMatchObject({
      loaded: null,
      issues: ["no_previous_trip", "no_coordinates"],
    });
    answer = () => null;
    const island = await newTrip(await loadOf(a, b));
    await route();
    expect((await read(island.id)).suggestedMiles).toMatchObject({
      loaded: null,
      status: "incomplete",
      issues: ["no_previous_trip", "no_route"],
    });
    // Not asked again at once, but in a week; an answer is, in half a year.
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);
    await t.db.update(routeLeg).set({ answeredAt: new Date(Date.now() - 8 * 24 * HOUR) });
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(true);
    answer = () => 80;
    await route();
    expect((await read(island.id)).suggestedMiles?.loaded).toBe(80);
    await t.db.update(routeLeg).set({ answeredAt: new Date(Date.now() - 8 * 24 * HOUR) });
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);
  });

  it("get past a leg the service always fails, and ask for it again later", async () => {
    const [a, b, c] = [await place(32), await place(33), await place(34)];
    const made = await newTrip([...(await loadOf(a, b)), { kind: "terminal", facilityId: c }]);
    answer = (_, to) => {
      if (to.lat === 34) throw new RouterUnavailable("HTTP 500");
      return 77;
    };
    await route();
    expect((await read(made.id)).suggestedMiles).toMatchObject({ loaded: 77, status: "pending" });
    // Left alone a minute, while other trips' legs are asked for.
    const other = await newTrip(await loadOf(b, a));
    asked.length = 0;
    await route();
    expect((await read(other.id)).suggestedMiles?.loaded).toBe(77);
    expect(asked).toHaveLength(1);
    answer = () => 80;
    later += 61_000;
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(true);
    await route();
    expect((await read(made.id)).suggestedMiles).toMatchObject({ status: "incomplete" });
  });

  it("wait as long as a busy service asks, whatever is written meanwhile", async () => {
    const [a, b] = [await place(32), await place(33)];
    const made = await newTrip(await loadOf(a, b));
    answer = () => {
      throw new RouterUnavailable("HTTP 429", HOUR);
    };
    await runner.runOnce("routing");
    const waiting = async () => (await t.db.select().from(job).where(eq(job.kind, ROUTE_JOB)))[0];
    const first = await waiting();
    expect(first).toMatchObject({ status: "queued", attempts: 1, lastError: "routing service: HTTP 429" });
    expect(first?.runAfter.getTime()).toBeGreaterThan(Date.now() + HOUR / 2);
    await ok(send("PATCH", `/v1/trips/${made.id}`, { notes: "Call first" }));
    expect((await waiting())?.runAfter).toEqual(first?.runAfter);
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);
    later += HOUR;
  });

  it("are not promised on a trip that is closed", async () => {
    const [a, b] = [await place(32), await place(33)];
    const made = await newTrip(await loadOf(a, b));
    const closed = await ok<TripRec>(send("PUT", `/v1/trips/${made.id}/cancellation`, { reason: "weather" }));
    expect(closed.suggestedMiles).toBeNull();
    expect((await read(made.id)).suggestedMiles).toBeNull();
  });

  it("are the office's to see, and pay nothing until they are entered", async () => {
    const [a, b] = [await place(32), await place(33)];
    const people = await ok<{ items: Array<Rec & { username: string }> }>(
      send("GET", "/v1/principals?limit=100"),
    );
    const principalId = people.items.find((p) => p.username === "mi-driver")?.id;
    const dan = await ok(
      send("POST", "/v1/drivers", { name: "Dan", principalId, payRates: { loadedRatePerMile: 0.5 } }),
      201,
    );
    const made = await newTrip(await loadOf(a, b), { driverId: dan.id });
    await route();
    const office = await read(made.id);
    expect(office.suggestedMiles?.loaded).toBe(300);
    expect(office.pay?.[0]?.loaded).toEqual({ miles: null, amount: null });
    expect(await read(made.id, driverUser)).not.toHaveProperty("suggestedMiles");
    const accepted = await ok<TripRec>(send("PATCH", `/v1/trips/${made.id}`, { loadedMiles: 300 }));
    expect(accepted.pay?.[0]?.loaded).toEqual({ miles: 300, amount: 150 });
  });

  it("keep each tenant's distances apart", async () => {
    const [a, b] = [await place(32), await place(33)];
    await newTrip(await loadOf(a, b));
    await route();
    await t.db.execute(
      sql`insert into tenant (id, slug, name) values ('00000000-0000-4000-8000-0000000000aa', 'other', 'Other')`,
    );
    const seen = await runInTenant("00000000-0000-4000-8000-0000000000aa", () =>
      t.db.select().from(routeLeg),
    );
    expect(seen).toHaveLength(0);
    expect(await t.db.select().from(routeLeg)).toHaveLength(1);
  });

  it("make an hours of service plan drive the road's miles", async () => {
    const [yard, a, b, c] = [await place(32), await place(32.1), await place(33.1), await place(33.3)];
    answer = (from, to) => Math.abs(from.lat - to.lat) * 200;
    const before = await newTrip([
      { kind: "terminal", facilityId: a },
      { kind: "terminal", facilityId: yard },
    ]);
    const stops = [...(await loadOf(a, b)), { kind: "terminal", facilityId: c }];
    const made = await newTrip(stops, { previousTripId: before.id });
    await ok(send("PUT", `/v1/trips/${before.id}/cancellation`, { reason: "weather" }));
    type Plan = { miles: number; stops: Array<{ miles: number }>; warnings: Array<{ code: string }> };
    const plan = async () => {
      const p = await ok<Plan>(send("GET", `/v1/trips/${made.id}/hours-plan`));
      return { miles: p.stops.map((s) => s.miles), codes: p.warnings.map((w) => w.code) };
    };
    await ok(send("DELETE", `/v1/trips/${before.id}/cancellation`));
    await route();
    // The trip before is still to be driven, so this one starts where it ends.
    expect(await plan()).toMatchObject({ miles: [20, 200, 40] });
    expect((await plan()).codes).not.toContain("miles_estimated");
    // Entered miles are the loaded legs', and the empty leg keeps its own.
    await ok(send("PATCH", `/v1/trips/${made.id}`, { loadedMiles: 220, deadheadMiles: 60 }));
    expect((await plan()).miles).toEqual([20, 220, 40]);
    // Deadhead too short to hold the empty legs is the run to the first stop.
    await ok(send("PATCH", `/v1/trips/${made.id}`, { deadheadMiles: 25 }));
    expect((await plan()).miles).toEqual([25, 220, 40]);
    // Enough to hold them, but the run to the first stop is known to be longer
    // than what that leaves.
    await ok(send("PATCH", `/v1/trips/${made.id}`, { deadheadMiles: 45 }));
    expect((await plan()).miles).toEqual([20, 220, 40]);
  });
});

type LoadRec = Rec & {
  miles: number | null;
  stops: Rec[];
  suggestedMiles?: {
    miles: number | null;
    status: string;
    issues: string[];
    legs: Array<{ stopId: string; miles: number | null }>;
  } | null;
};

describe("suggested load miles", () => {
  const stopAt = (type: string, facilityId: string, hours: number) => ({
    type,
    facilityId,
    appointmentStart: ahead(hours),
  });
  const newLoad = (stops: object[], extra: object = {}) =>
    ok<LoadRec>(send("POST", "/v1/loads", { customerId, stops, ...extra }), 201);
  const readLoad = (id: string, h: H = owner) => ok<LoadRec>(send("GET", `/v1/loads/${id}`, undefined, h));

  it("are worked out over the planned stops with no trip, and never entered", async () => {
    const [a, b, c] = [await place(32), await place(33), await place(33.5)];
    const made = await newLoad([
      stopAt("pickup", a, 2),
      stopAt("delivery", b, 20),
      stopAt("delivery", c, 40),
    ]);
    expect(made.suggestedMiles).toMatchObject({ miles: null, status: "pending", issues: [] });
    await route();
    const got = await readLoad(made.id);
    expect(got.suggestedMiles).toEqual({
      miles: 450,
      status: "ready",
      issues: [],
      legs: [
        { stopId: got.stops[1]?.id, miles: 300 },
        { stopId: got.stops[2]?.id, miles: 150 },
      ],
    });
    expect(got.miles).toBeNull();
    const list = await ok<{ items: LoadRec[] }>(send("GET", "/v1/loads?limit=100&order=newest"));
    expect(list.items.find((i) => i.id === made.id)?.suggestedMiles).toEqual(got.suggestedMiles);

    // Entered miles stand, and the suggestion follows the stops.
    await ok(send("PATCH", `/v1/loads/${made.id}`, { miles: 450 }));
    const moved = await ok<LoadRec>(
      send("PATCH", `/v1/loads/${made.id}/stops/${got.stops[2]?.id}`, { facilityId: await place(34) }),
    );
    expect(moved).toMatchObject({ miles: 450, suggestedMiles: { miles: null, status: "pending" } });
    await route();
    expect(await readLoad(made.id)).toMatchObject({ miles: 450, suggestedMiles: { miles: 600 } });
  });

  it("are a trip's too, asked for once", async () => {
    const [a, b] = [await place(32), await place(33)];
    const made = await newLoad([stopAt("pickup", a, 2), stopAt("delivery", b, 20)], { hazmat: true });
    const trip = await newTrip(made.stops.map((s) => ({ loadStopId: s.id })));
    await route();
    expect(asked.map((x) => x.hazmat)).toEqual([true]);
    expect((await read(trip.id)).suggestedMiles?.loaded).toBe(300);
    expect((await readLoad(made.id)).suggestedMiles?.miles).toBe(300);
  });

  it("say what is missing", async () => {
    const [a, b, nowhere] = [await place(32), await place(33), await place(null)];
    const half = await newLoad([stopAt("pickup", a, 2), stopAt("pickup", b, 4)]);
    const lost = await newLoad([stopAt("pickup", a, 2), stopAt("delivery", nowhere, 20)]);
    expect((await newLoad([stopAt("pickup", a, 2)])).suggestedMiles).toBeNull();
    answer = () => null;
    const island = await newLoad([stopAt("pickup", b, 2), stopAt("delivery", a, 20)]);
    await route();
    const said = async (l: LoadRec) => (await readLoad(l.id)).suggestedMiles;
    expect(await said(half)).toMatchObject({ miles: null, issues: ["no_delivery", "no_route"] });
    expect(await said(lost)).toMatchObject({
      miles: null,
      status: "incomplete",
      issues: ["no_coordinates"],
    });
    expect(await said(island)).toMatchObject({ miles: null, status: "incomplete", issues: ["no_route"] });
  });

  it("are noticed by the tick, and not asked for once the load is closed or long delivered", async () => {
    const [a, b] = [await place(32), await place(33)];
    const made = await newLoad([stopAt("pickup", a, 2), stopAt("delivery", b, 20)]);
    await t.db.delete(job);
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(true);
    await t.db.delete(job);
    await ok(send("PUT", `/v1/loads/${made.id}/cancellation`, { reason: "customer_cancelled" }));
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);
    expect((await readLoad(made.id)).suggestedMiles).toBeNull();
    const back = await ok<LoadRec>(send("DELETE", `/v1/loads/${made.id}/cancellation`));
    expect(back.suggestedMiles).toMatchObject({ status: "pending" });
    await t.db.delete(job);

    // Delivered 31 days ago.
    const trip = await newTrip(made.stops.map((s) => ({ loadStopId: s.id })));
    await t.db.delete(job);
    const then = new Date(Date.now() - 31 * 24 * HOUR).toISOString();
    await t.db.execute(sql`update trip_stop set actual_arrival = ${then}::timestamptz,
      actual_departure = ${then}::timestamptz, arrival_source = 'manual', departure_source = 'manual' where trip_id = ${trip.id}`);
    await t.db.execute(sql`update trip set dispatched_at = ${then}::timestamptz, dispatched_by = created_by,
      started_at = ${then}::timestamptz, delivered_at = ${then}::timestamptz where id = ${trip.id}`);
    expect((await readLoad(made.id)).deliveredAt).toBe(then);
    expect((await readLoad(made.id)).suggestedMiles).toBeNull();
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);
  });

  it("are not asked for on an open load left behind long ago, until it is changed", async () => {
    const [a, b] = [await place(32), await place(33)];
    const made = await newLoad([stopAt("pickup", a, 2), stopAt("delivery", b, 20)]);
    await t.db.delete(job);
    const old = new Date(Date.now() - 31 * 24 * HOUR).toISOString();
    await t.db.execute(sql`update load set updated_at = ${old}::timestamptz where id = ${made.id}`);
    // Its appointments are still ahead.
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(true);
    await t.db.delete(job);
    await t.db.execute(sql`update load_stop set appointment_start = ${old}::timestamptz, appointment_end = null
      where load_id = ${made.id}`);
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);
    expect((await readLoad(made.id)).suggestedMiles).toBeNull();
    const touched = await ok<LoadRec>(send("PATCH", `/v1/loads/${made.id}`, { notes: "Still on" }));
    expect(touched.suggestedMiles).toMatchObject({ status: "pending" });
    expect(await t.db.select().from(job).where(eq(job.kind, ROUTE_JOB))).toHaveLength(1);
  });

  it("wait behind the legs of trips", async () => {
    const places = await Promise.all([32, 33, 34, 35, 36, 37].map((lat) => place(lat)));
    for (const to of places.slice(1, 5)) {
      await newLoad([stopAt("pickup", places[0] as string, 2), stopAt("delivery", to, 20)]);
    }
    await newTrip([
      { kind: "terminal", facilityId: places[4] },
      { kind: "terminal", facilityId: places[5] },
    ]);
    await route();
    expect(asked).toHaveLength(5);
    expect(asked[0]?.to.lat).toBe(37);
  });

  it("are not shown to a driver, and make no change of their own in the journal", async () => {
    const [a, b] = [await place(32), await place(33)];
    const people = await ok<{ items: Array<Rec & { username: string }> }>(
      send("GET", "/v1/principals?limit=100"),
    );
    const principalId = people.items.find((p) => p.username === "mi-driver")?.id;
    const drivers = await ok<{ items: Array<Rec & { principalId?: string }> }>(
      send("GET", "/v1/drivers?limit=100"),
    );
    const driverId =
      drivers.items.find((d) => d.principalId === principalId)?.id ??
      (await ok(send("POST", "/v1/drivers", { name: "Dan", principalId }), 201)).id;
    const made = await newLoad([stopAt("pickup", a, 2), stopAt("delivery", b, 20)]);
    await newTrip(
      made.stops.map((s) => ({ loadStopId: s.id })),
      { driverId },
    );
    await route();
    expect(await readLoad(made.id, driverUser)).not.toHaveProperty("suggestedMiles");
    await ok(send("PATCH", `/v1/loads/${made.id}`, { notes: "Call first" }));
    const events = await t.db.execute(
      sql`select payload::text as payload from events where entity_id = ${made.id}`,
    );
    expect(events.rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(events.rows)).not.toContain("suggestedMiles");
  });
});

type RouteRec = {
  provider: string | null;
  status: string;
  attribution: string | null;
  truck: { onRoute: boolean; milesToNextStop: number | null } | null;
  legs: Array<{
    fromStopId: string | null;
    stopId: string;
    provider: string | null;
    kind: string | null;
    progress: string;
    miles: number | null;
    issue: string | null;
    driven: { coordinates: number[][] } | null;
    ahead: { coordinates: number[][] } | null;
  }>;
};

describe("a route to draw", () => {
  const routeOf = (path: string, h: H = owner) => ok<RouteRec>(send("GET", `${path}/route`, undefined, h));
  const people = async () =>
    (await ok<{ items: Array<Rec & { username: string }> }>(send("GET", "/v1/principals?limit=100"))).items;
  const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

  it("is straight until the road is known, and then the road, for a trip and its load", async () => {
    const [a, b] = [await place(32), await place(33)];
    const stops = await loadOf(a, b);
    const made = await newTrip(stops);
    const loadId = ((made.stops[0] as Rec).load as Rec).id;
    const before = await routeOf(`/v1/trips/${made.id}`);
    expect(before).toMatchObject({ provider: "valhalla", status: "pending", attribution: null });
    expect(before.legs).toMatchObject([
      { fromStopId: null, kind: null, issue: "no_previous_trip", ahead: null },
      { fromStopId: made.stops[0]?.id, kind: "straight", issue: "waiting", progress: "ahead" },
    ]);
    await route();
    const trip = await routeOf(`/v1/trips/${made.id}`);
    expect(trip.status).toBe("incomplete");
    expect(trip.legs[1]).toMatchObject({
      kind: "road",
      miles: 300,
      issue: null,
      driven: null,
      ahead: {
        coordinates: [
          [-96.8, 32],
          [-96.7, 32.5],
          [-96.8, 33],
        ],
      },
    });
    const load = await routeOf(`/v1/loads/${loadId}`);
    expect(load).toMatchObject({ status: "ready", attribution: "© OpenStreetMap contributors" });
    expect(load.legs).toHaveLength(1);
    expect(load.legs[0]?.ahead).toEqual(trip.legs[1]?.ahead);
    expect((await send("GET", `/v1/trips/${loadId}/route`)).status).toBe(404);
    expect((await send("GET", `/v1/loads/${made.id}/route`)).status).toBe(404);
  });

  it("follows the built-in map where no service is named, and says hazmat was not checked", async () => {
    // Dallas to Memphis.
    const [a, b] = [await place(32.777), await place(35.149)];
    await ok(send("PATCH", `/v1/facilities/${b}`, { lat: 35.149, lng: -90.049 }));
    const made = await newTrip(await loadOf(a, b, { hazmat: true }));
    const own = createJobRunner({ db: t.db, handlers: [routeHandler(t.db, highwayRouter())], log: quiet });
    while (await own.runOnce("routing")) {}
    const drawn = await ok<{ attribution: string; legs: Array<Record<string, unknown>> }>(
      send("GET", `/v1/trips/${made.id}/route`),
    );
    expect(drawn.attribution).toContain("Census");
    const leg = drawn.legs.at(-1);
    expect(leg).toMatchObject({ kind: "road", provider: "highways", hazmat: "not_checked", issue: null });
    expect(leg?.miles).toBeGreaterThan(440);
    expect(leg?.miles).toBeLessThan(465);
  });

  it("keeps a service's answers when only the built-in map is left, and says whose they are", async () => {
    const [a, b] = [await place(32), await place(33)];
    const made = await newTrip(await loadOf(a, b));
    await route();
    // The built-in map is asked for nothing it can't do better, and a service for all of the map's.
    expect(await routeIfNeeded(t.db, "highways")).toBe(false);
    await t.db.update(routeLeg).set({ provider: "highways" });
    expect((await routeOf(`/v1/trips/${made.id}`)).legs[1]).toMatchObject({
      kind: "road",
      provider: "highways",
    });
    expect(await routeIfNeeded(t.db, "highways")).toBe(false);
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(true);
    // An answer from before anyone was named is asked for again.
    await t.db.delete(job);
    await t.db.update(routeLeg).set({ provider: null });
    expect(await routeIfNeeded(t.db, "highways")).toBe(true);
  });

  it("asks again for an answer of another service, or from before lines were kept", async () => {
    const [a, b] = [await place(32), await place(33)];
    const made = await newTrip(await loadOf(a, b));
    await route();
    await t.db.update(routeLeg).set({ provider: null, line: null });
    expect((await read(made.id)).suggestedMiles?.loaded).toBe(300);
    expect((await routeOf(`/v1/trips/${made.id}`)).legs[1]).toMatchObject({
      kind: "straight",
      miles: 300,
      issue: "waiting",
    });
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(true);
    await route();
    expect((await routeOf(`/v1/trips/${made.id}`)).legs[1]?.kind).toBe("road");
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);
    expect(await routeIfNeeded(t.db, "osrm")).toBe(true);
  });

  it("splits the leg being driven at the truck, for whoever may see positions", async () => {
    const [yard, a, b] = [await place(31), await place(32), await place(33)];
    const principalId = (await people()).find((p) => p.username === "mi-driver")?.id;
    const held = await ok<{ items: Array<Rec & { principalId: string | null }> }>(
      send("GET", "/v1/drivers?limit=100"),
    );
    const mine =
      held.items.find((d) => d.principalId === principalId)?.id ??
      (await ok(send("POST", "/v1/drivers", { name: "Dee", principalId }), 201)).id;
    const other = (await ok(send("POST", "/v1/drivers", { name: "Olu" }), 201)).id;
    const truck = await ok(send("POST", "/v1/trucks", { unitNumber: `R${n}` }), 201);
    const elsewhere = await newTrip(
      [
        { kind: "terminal", facilityId: a },
        { kind: "terminal", facilityId: yard },
      ],
      { driverId: other },
    );
    const made = await newTrip(await loadOf(a, b), {
      driverId: mine,
      truckId: truck.id,
      previousTripId: elsewhere.id,
    });
    const loadId = ((made.stops[0] as Rec).load as Rec).id;
    await route();
    await ok(send("PUT", `/v1/trips/${made.id}/dispatch`));
    await ok(
      send("PATCH", `/v1/trips/${made.id}/stops/${made.stops[0]?.id}`, {
        actualArrival: at(-3),
        actualDeparture: at(-2),
      }),
    );
    await t.db.execute(sql`
      insert into position (truck_id, recorded_at, lat, lng, source, reported_by)
      select ${truck.id}::uuid, now() - interval '1 hour', 32.5, -96.7, 'device', id from principal limit 1`);

    const office = await routeOf(`/v1/trips/${made.id}`);
    expect(office.legs.map((l) => [l.progress, l.kind])).toEqual([
      ["done", "road"],
      ["current", "road"],
    ]);
    expect(office.truck).toMatchObject({ onRoute: true, milesToNextStop: 150 });
    expect(office.legs[1]?.driven?.coordinates.at(-1)).toEqual([-96.7, 32.5]);
    expect((await routeOf(`/v1/loads/${loadId}`)).truck).toEqual(office.truck);

    await t.db.execute(sql`update trip set crew_since = now() - interval '5 hours' where id = ${made.id}`);
    // The driver sees their own trip's road, the way from where another
    // driver's trip ended included, and not its miles.
    const own = await routeOf(`/v1/trips/${made.id}`, driverUser);
    expect(own.truck).toEqual(office.truck);
    expect(own.legs).toMatchObject([
      { kind: "road", issue: null, progress: "done", miles: null },
      { kind: "road", progress: "current", miles: null, driven: office.legs[1]?.driven },
    ]);
    expect(own.legs[0]?.driven?.coordinates[0]).toEqual([-96.8, 31]);
    expect((await read(made.id)).origin).toMatchObject({ tripId: elsewhere.id });
    expect((await send("GET", `/v1/trips/${elsewhere.id}/route`, undefined, driverUser)).status).toBe(404);
    expect((await send("GET", `/v1/loads/${loadId}/route`, undefined, driverUser)).status).toBe(403);
  });
});
