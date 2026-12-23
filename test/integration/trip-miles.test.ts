import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { events, job, routeLeg, trip as tripTable } from "../../src/db/schema/index.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { fillMiles } from "../../src/routing/fill.js";
import { highwayRouter } from "../../src/routing/highways.js";
import {
  FILL_JOB,
  fillHandler,
  queueRouteTick,
  ROUTE_JOB,
  routeHandler,
  routeIfNeeded,
  routeTickHandler,
  STAND_IN_JOB,
  standInHandler,
} from "../../src/routing/job.js";
import type { Point } from "../../src/routing/legs.js";
import { paceOf } from "../../src/routing/pace.js";
import { RouterUnavailable, type TruckRouter } from "../../src/routing/router.js";
import { pruneSeenStarts } from "../../src/routing/store.js";
import { runInTenant } from "../../src/tenancy/context.js";
import { forgetTunables, instanceTunables, setInstanceTunables } from "../../src/tenancy/settings.js";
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
  review: string | null;
};
type TripRec = Rec & {
  loadedMilesSource: string | null;
  deadheadMilesSource: string | null;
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
let service: TestApp["config"]["routing"];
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
      : {
          miles,
          line: [from, { lat: (from.lat + to.lat) / 2, lng: from.lng + 0.1 }, to],
          pace: paceOf([{ miles, seconds: miles * 60 }]),
        };
  },
};
const quiet = { log() {}, warn() {}, error() {} };

beforeAll(async () => {
  t = await testApp({ VALHALLA_URL: "http://valhalla.invalid:8002" });
  service = t.config.routing;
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
      fillHandler(t.db, "valhalla"),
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
  t.config.routing = service;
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
// What the tick does for this tenant.
const fill = () => fillMiles(t.db, t.config.routing?.provider ?? "valhalla", Date.now() + 60_000);
// The server as one that names no service, until the next test.
const onMapOnly = () => {
  t.config.routing = { provider: "highways" };
};
const setFill = (milesFill: "auto" | "all" | "suggest") => {
  setInstanceTunables({ ...instanceTunables(), milesFill });
  forgetTunables();
};

describe("suggested trip miles", () => {
  it("are worked out in the background, split by whether freight is aboard, and filled in", async () => {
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
      review: null,
    });
    expect(got).toMatchObject({
      loadedMiles: 300,
      loadedMilesSource: "calculated",
      deadheadMiles: 90,
      deadheadMilesSource: "calculated",
    });
    const list = await ok<{ items: TripRec[] }>(send("GET", "/v1/trips?limit=100"));
    expect(list.items.find((i) => i.id === made.id)?.suggestedMiles).toEqual(got.suggestedMiles);

    // Entered miles stand, whatever the route says.
    const kept = await ok<TripRec>(send("PATCH", `/v1/trips/${made.id}`, { loadedMiles: 312.5 }));
    expect(kept).toMatchObject({
      loadedMiles: 312.5,
      loadedMilesSource: "entered",
      deadheadMilesSource: "calculated",
      suggestedMiles: { loaded: 300 },
    });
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

  it("are paid by the mile, and the route behind them is the office's to see", async () => {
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
    expect(office.pay?.[0]?.loaded).toEqual({ miles: 300, amount: 150 });
    const own = await read(made.id, driverUser);
    expect(own).not.toHaveProperty("suggestedMiles");
    expect(own).toMatchObject({ loadedMiles: 300, loadedMilesSource: "calculated" });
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

  it("are not called estimated by a plan for a leg measured or behind the truck", async () => {
    const [yard, a, b, c] = [await place(32), await place(32.5), await place(33.5), await place(33.7)];
    const before = await newTrip([
      { kind: "terminal", facilityId: b },
      { kind: "terminal", facilityId: yard },
    ]);
    const truck = await ok(send("POST", "/v1/trucks", { unitNumber: `E${++n}` }), 201);
    const driver = await ok(send("POST", "/v1/drivers", { name: `Est ${n}` }), 201);
    const made = await newTrip([...(await loadOf(a, b)), { kind: "terminal", facilityId: c }], {
      previousTripId: before.id,
      truckId: truck.id,
      driverId: driver.id,
    });
    await route();
    await ok(send("PUT", `/v1/trips/${made.id}/dispatch`));
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: new Date(Date.now() - 4 * HOUR) })
      .where(eq(tripTable.id, made.id));
    const seen = (minutes: number, lat: number) =>
      t.db.execute(sql`
        insert into position (truck_id, recorded_at, lat, lng, source, reported_by)
        select ${truck.id}::uuid, now() - make_interval(mins => ${minutes}), ${lat}, -96.7, 'device', id
        from principal limit 1`);
    type Plan = { miles: number; stops: Array<{ miles: number }>; warnings: Array<{ code: string }> };
    const plan = async () => {
      const p = await ok<Plan>(send("GET", `/v1/trips/${made.id}/hours-plan`));
      return { stops: p.stops.length, guessed: p.warnings.some((w) => w.code === "miles_estimated") };
    };
    // On its way to the first stop, far from where the trip starts.
    await seen(30, 32.25);
    expect(await plan()).toEqual({ stops: 3, guessed: false });
    // At the first stop, and past it.
    const first = `/v1/trips/${made.id}/stops/${made.stops[0]?.id}`;
    const at = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
    await ok(send("PATCH", first, { actualArrival: at(0.4) }));
    expect(await plan()).toEqual({ stops: 3, guessed: false });
    await ok(send("PATCH", first, { actualDeparture: at(0.3) }));
    await seen(6, 33);
    expect(await plan()).toEqual({ stops: 2, guessed: false });
    // A leg still ahead whose road is not known is a guess.
    await ok(send("PATCH", `/v1/facilities/${c}`, { lat: 33.8, lng: -96.8 }));
    expect(await plan()).toEqual({ stops: 2, guessed: true });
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

describe("miles filled in", () => {
  afterEach(() => setFill("auto"));
  const ends = async () => [await place(32), await place(33), await place(34)] as [string, string, string];
  // A trip already driven: every stop left.
  const drive = async (id: string, payRates: object = { loadedRatePerMile: 0.5 }) => {
    const truck = await ok(send("POST", "/v1/trucks", { unitNumber: `M${++n}` }), 201);
    const driver = await ok(send("POST", "/v1/drivers", { name: `Driver ${n}`, payRates }), 201);
    await ok(send("PATCH", `/v1/trips/${id}`, { truckId: truck.id, driverId: driver.id }));
    await ok(send("PUT", `/v1/trips/${id}/dispatch`));
    let at = Date.now() - 10 * HOUR;
    for (const s of (await read(id)).stops) {
      await ok(
        send("PATCH", `/v1/trips/${id}/stops/${s.id}`, {
          actualArrival: new Date(at).toISOString(),
          actualDeparture: new Date(at + HOUR / 2).toISOString(),
        }),
      );
      at += HOUR;
    }
    return driver.id;
  };

  it("follow the stops, never touch a person's number, and come back when it is cleared", async () => {
    const [a, b, c] = await ends();
    const made = await newTrip(await loadOf(a, b), { deadheadMiles: 12 });
    await route();
    expect(await read(made.id)).toMatchObject({ loadedMiles: 300, deadheadMiles: 12 });
    // A form saved as it was leaves a calculated number calculated.
    const saved = await ok<TripRec>(send("PATCH", `/v1/trips/${made.id}`, { loadedMiles: 300, notes: "x" }));
    expect(saved.loadedMilesSource).toBe("calculated");
    const longer = await ok<TripRec>(
      send("PATCH", `/v1/trips/${made.id}`, {
        stops: [...saved.stops.map((s) => ({ id: s.id })), ...(await loadOf(b, c))],
      }),
    );
    expect(longer).toMatchObject({ loadedMiles: null, loadedMilesSource: null, deadheadMiles: 12 });
    await route();
    expect(await read(made.id)).toMatchObject({ loadedMiles: 600, deadheadMilesSource: "entered" });
    await ok(send("PATCH", `/v1/trips/${made.id}`, { loadedMiles: 500 }));
    await fill();
    expect(await read(made.id)).toMatchObject({
      loadedMiles: 500,
      loadedMilesSource: "entered",
      suggestedMiles: { loaded: 600, review: "differs" },
    });
    expect(await ok(send("PATCH", `/v1/trips/${made.id}`, { loadedMiles: null }))).toMatchObject({
      loadedMiles: 600,
      loadedMilesSource: "calculated",
    });
    const said = await t.db.select().from(events).where(eq(events.entityId, made.id));
    const byRoute = said.filter((e) => (e.payload as { source?: string }).source === "route");
    expect(byRoute.length).toBeGreaterThan(2);
    expect(byRoute.every((e) => e.actorKind === "system")).toBe(true);
  });

  it("notice what another record changed: the trip before, a facility moved", async () => {
    const [a, b, c] = await ends();
    const before = await newTrip([
      { kind: "terminal", facilityId: b },
      { kind: "terminal", facilityId: c },
    ]);
    const made = await newTrip(await loadOf(a, b), { previousTripId: before.id });
    await route();
    expect(await read(made.id)).toMatchObject({ loadedMiles: 300, deadheadMiles: 600 });
    await ok(send("PUT", `/v1/trips/${before.id}/cancellation`, { reason: "weather" }));
    await ok(send("PATCH", `/v1/facilities/${b}`, { lat: 33.5, lng: -96.8 }));
    await fill();
    expect(await read(made.id)).toMatchObject({ loadedMiles: null, deadheadMiles: null });
    await routeIfNeeded(t.db, "valhalla");
    await route();
    expect(await read(made.id)).toMatchObject({
      loadedMiles: 450,
      deadheadMiles: null,
      suggestedMiles: { review: "incomplete", issues: ["no_previous_trip"] },
    });
  });

  it("stay as they were once a trip is completed, brought in step first", async () => {
    const [a, b, c] = await ends();
    const made = await newTrip(await loadOf(a, b));
    await route();
    await drive(made.id);
    // The road to the new place is known already, but nothing has filled it in.
    await newTrip(await loadOf(a, c));
    await route();
    await ok(send("PATCH", `/v1/facilities/${b}`, { lat: 34, lng: -96.8 }));
    const done = await ok<TripRec>(send("PUT", `/v1/trips/${made.id}/completion`));
    expect(done).toMatchObject({ status: "completed", loadedMiles: 600, loadedMilesSource: "calculated" });
    await ok(send("PATCH", `/v1/facilities/${b}`, { lat: 33, lng: -96.8 }));
    await fill();
    expect(await read(made.id)).toMatchObject({
      loadedMiles: 600,
      // Its deadhead is still missing: no trip before it.
      suggestedMiles: { loaded: 300, review: "incomplete", issues: ["no_previous_trip"] },
    });
    // Reopened, they follow the route again.
    expect(await ok(send("DELETE", `/v1/trips/${made.id}/completion`))).toMatchObject({ loadedMiles: 300 });
    await ok(send("PUT", `/v1/trips/${made.id}/completion`));
    const fixed = await ok<TripRec>(
      send("PATCH", `/v1/trips/${made.id}/pay`, { loadedMiles: 310, was: { loadedMiles: 300 } }),
    );
    expect(fixed).toMatchObject({ loadedMiles: 310, loadedMilesSource: "entered" });
  });

  it("are dropped when the trip is cancelled, and come back when it is reinstated", async () => {
    const [a, b] = await ends();
    const made = await newTrip(await loadOf(a, b), { deadheadMiles: 20 });
    await route();
    const off = await ok<TripRec>(send("PUT", `/v1/trips/${made.id}/cancellation`, { reason: "weather" }));
    expect(off).toMatchObject({ loadedMiles: null, loadedMilesSource: null, deadheadMiles: 20 });
    await fill();
    expect((await read(made.id)).loadedMiles).toBeNull();
    const on = await ok<TripRec>(send("DELETE", `/v1/trips/${made.id}/cancellation`));
    expect(on).toMatchObject({ loadedMiles: 300, loadedMilesSource: "calculated", deadheadMiles: 20 });
  });

  it("keep the loaded miles an approved statement shared a load by", async () => {
    const [a, b, c] = await ends();
    const [pickup, delivery] = await loadOf(a, c, {
      rateItems: [{ type: "linehaul", amount: 1000 }],
    });
    const first = await newTrip([pickup as object, { kind: "relay", facilityId: b }], { deadheadMiles: 0 });
    const second = await newTrip([{ kind: "relay", facilityId: b }, delivery as object], {
      deadheadMiles: 0,
    });
    await route();
    expect([(await read(first.id)).loadedMiles, (await read(second.id)).loadedMiles]).toEqual([300, 300]);
    const driverId = await drive(first.id, { payMethod: "percent", revenuePercent: 50 });
    await ok(send("PUT", `/v1/trips/${first.id}/completion`));
    const statement = await ok(
      send("POST", "/v1/settlements", {
        driverId,
        periodStart: new Date(Date.now() - 3 * 24 * HOUR).toISOString().slice(0, 10),
        periodEnd: new Date(Date.now() + 24 * HOUR).toISOString().slice(0, 10),
      }),
      201,
    );
    expect(statement.netPay).toBe(250);
    await ok(send("PATCH", `/v1/facilities/${c}`, { lat: 35, lng: -96.8 }));
    await ok(send("POST", `/v1/settlements/${statement.id}/approve`));
    await routeIfNeeded(t.db, "valhalla");
    await route();
    await ok(send("PUT", `/v1/trips/${second.id}/cancellation`, { reason: "weather" }));
    await ok(send("DELETE", `/v1/trips/${second.id}/cancellation`));
    expect(await read(second.id)).toMatchObject({ loadedMiles: 300, suggestedMiles: { loaded: 600 } });
    await ok(send("POST", `/v1/settlements/${statement.id}/reopen`));
    await fill();
    expect((await read(second.id)).loadedMiles).toBe(600);
  });

  it("reach a trip completed before its route was known, once", async () => {
    const [a, b] = await ends();
    const made = await newTrip(await loadOf(a, b), { deadheadMiles: 0 });
    await route();
    await drive(made.id);
    await ok(send("PATCH", `/v1/facilities/${b}`, { lat: 33.1, lng: -96.8 }));
    const done = await ok<TripRec>(send("PUT", `/v1/trips/${made.id}/completion`));
    expect(done).toMatchObject({ loadedMiles: null, suggestedMiles: { status: "pending", review: null } });
    await route();
    expect(await read(made.id)).toMatchObject({ status: "completed", loadedMiles: 330 });
    await ok(send("PATCH", `/v1/facilities/${b}`, { lat: 33, lng: -96.8 }));
    await fill();
    expect((await read(made.id)).loadedMiles).toBe(330);
    // Emptied by a correction, they stay so.
    await ok(send("PATCH", `/v1/trips/${made.id}/pay`, { loadedMiles: null, was: { loadedMiles: 330 } }));
    await fill();
    expect((await read(made.id)).loadedMiles).toBeNull();
  });

  it("ask for the deadhead of a trip cancelled after dispatch", async () => {
    const [a, b, c] = await ends();
    const before = await newTrip([
      { kind: "terminal", facilityId: b },
      { kind: "terminal", facilityId: c },
    ]);
    const made = await newTrip(await loadOf(a, b), { previousTripId: before.id });
    await route();
    const early = await ok<TripRec>(send("PUT", `/v1/trips/${made.id}/cancellation`, { reason: "weather" }));
    expect(early.suggestedMiles?.review).toBeNull();
    await ok(send("DELETE", `/v1/trips/${made.id}/cancellation`));
    const truck = await ok(send("POST", "/v1/trucks", { unitNumber: `M${++n}` }), 201);
    const driver = await ok(send("POST", "/v1/drivers", { name: `Driver ${n}` }), 201);
    await ok(send("PATCH", `/v1/trips/${made.id}`, { truckId: truck.id, driverId: driver.id }));
    await ok(send("PUT", `/v1/trips/${made.id}/dispatch`));
    const tonu = await ok<TripRec>(send("PUT", `/v1/trips/${made.id}/cancellation`, { reason: "tonu" }));
    expect(tonu).toMatchObject({ deadheadMiles: null, suggestedMiles: { deadhead: 600, review: "empty" } });
    const said = await ok<TripRec>(
      send("PATCH", `/v1/trips/${made.id}/pay`, { deadheadMiles: 0, was: { deadheadMiles: null } }),
    );
    expect(said).toMatchObject({ deadheadMiles: 0, suggestedMiles: { review: null } });
  });

  it("fill nothing in from the built-in map, not even no loaded miles, and leave it to a job of their own", async () => {
    const [a, b] = await ends();
    const made = await newTrip([
      { kind: "terminal", facilityId: a },
      { kind: "terminal", facilityId: b },
    ]);
    await route();
    expect((await read(made.id)).loadedMiles).toBe(0);
    await t.db.update(tripTable).set({ loadedMiles: null, loadedMilesSource: null });
    await t.db.update(routeLeg).set({ provider: "highways" });
    onMapOnly();
    await fill();
    expect((await read(made.id)).loadedMiles).toBeNull();
    setFill("all");
    await t.db.delete(job);
    await queueRouteTick(t.db);
    const own = createJobRunner({
      db: t.db,
      handlers: [routeTickHandler(t.db, "highways"), fillHandler(t.db, "highways")],
      log: quiet,
    });
    await own.runOnce("default");
    expect(await t.db.select().from(job).where(eq(job.kind, FILL_JOB))).toHaveLength(1);
    expect((await read(made.id)).loadedMiles).toBeNull();
    while (await own.runOnce("routing")) {}
    expect((await read(made.id)).loadedMiles).toBe(0);
  });

  it("wait for a person where the company says so, or the built-in map gave them", async () => {
    const [a, b] = await ends();
    setFill("suggest");
    const made = await newTrip(await loadOf(a, b), { deadheadMiles: 0 });
    await route();
    const seen = async () => {
      await fill();
      const { loadedMiles, suggestedMiles } = await read(made.id);
      return [loadedMiles, suggestedMiles?.loaded, suggestedMiles?.review];
    };
    expect(await seen()).toEqual([null, 300, "empty"]);
    await t.db.update(routeLeg).set({ provider: "highways" });
    // Where a service is named the map only stands in: nobody is to enter
    // anything, and nothing is filled in, even for a company that takes the map's.
    for (const mode of ["auto", "all"] as const) {
      setFill(mode);
      expect(await seen()).toEqual([null, 300, null]);
      expect((await read(made.id)).suggestedMiles?.status).toBe("pending");
    }
    onMapOnly();
    setFill("auto");
    expect(await seen()).toEqual([null, 300, "empty"]);
    setFill("all");
    expect(await seen()).toEqual([300, 300, null]);
    // A number filled in before stays while it fits, and goes when it doesn't.
    setFill("suggest");
    expect(await seen()).toEqual([300, 300, null]);
    await t.db.update(routeLeg).set({ miles: "310" });
    expect(await seen()).toEqual([null, 310, "empty"]);
  });

  it("leave a trip marked for a person alone until one enters a number", async () => {
    const [a, b] = await ends();
    const made = await newTrip(await loadOf(a, b), { deadheadMiles: 0 });
    // As migration 0089 leaves a trip delivered before it.
    await t.db.update(tripTable).set({ loadedMilesSource: "entered" }).where(eq(tripTable.id, made.id));
    await route();
    const old = await read(made.id);
    expect(old).toMatchObject({
      loadedMiles: null,
      loadedMilesSource: null,
      suggestedMiles: { review: "empty" },
    });
    expect(await ok(send("PATCH", `/v1/trips/${made.id}`, { loadedMiles: 300 }))).toMatchObject({
      loadedMiles: 300,
      loadedMilesSource: "entered",
    });
  });
});

type LoadRec = Rec & {
  miles: number | null;
  milesSource: string | null;
  stops: Rec[];
  suggestedMiles?: {
    review: string | null;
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

  it("are worked out over the planned stops with no trip, and filled in", async () => {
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
      review: null,
    });
    expect(got).toMatchObject({ miles: 450, milesSource: "calculated" });
    const list = await ok<{ items: LoadRec[] }>(send("GET", "/v1/loads?limit=100&order=newest"));
    expect(list.items.find((i) => i.id === made.id)?.suggestedMiles).toEqual(got.suggestedMiles);

    // Entered miles stand, and the suggestion follows the stops.
    await ok(send("PATCH", `/v1/loads/${made.id}`, { miles: 455 }));
    const moved = await ok<LoadRec>(
      send("PATCH", `/v1/loads/${made.id}/stops/${got.stops[2]?.id}`, { facilityId: await place(34) }),
    );
    expect(moved).toMatchObject({ miles: 455, suggestedMiles: { miles: null, status: "pending" } });
    await route();
    expect(await readLoad(made.id)).toMatchObject({
      miles: 455,
      milesSource: "entered",
      suggestedMiles: { miles: 600, review: "differs" },
    });
    // Cleared, they are the route's again, and follow it.
    const back = await ok<LoadRec>(send("PATCH", `/v1/loads/${made.id}`, { miles: null }));
    expect(back).toMatchObject({ miles: 600, milesSource: "calculated", suggestedMiles: { review: null } });
    const moving = await ok<LoadRec>(
      send("PATCH", `/v1/loads/${made.id}/stops/${got.stops[2]?.id}`, { facilityId: await place(35) }),
    );
    expect(moving).toMatchObject({ miles: null, milesSource: null });
    await route();
    expect(await readLoad(made.id)).toMatchObject({ miles: 900, milesSource: "calculated" });
    // Closed, they stay as they are.
    await ok(send("PUT", `/v1/loads/${made.id}/cancellation`, { reason: "customer_cancelled" }));
    await ok(send("PATCH", `/v1/facilities/${a}`, { lat: 31, lng: -96.8 }));
    await fill();
    expect(await readLoad(made.id)).toMatchObject({ miles: 900, suggestedMiles: null });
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
  truck: { onRoute: boolean; milesToNextStop: number | null; minutesToNextStop: number | null } | null;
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

  it("comes from the built-in map while the service can't answer, and from the service once it can", async () => {
    const mapped: number[] = [];
    // It has no road to anywhere north of 36.
    const map: TruckRouter = {
      provider: "highways",
      async route(from, to) {
        mapped.push(to.lat);
        const miles = Math.abs(from.lat - to.lat) * 200;
        return to.lat > 36
          ? null
          : { miles, line: [from, to], pace: paceOf([{ miles, seconds: miles * 90 }]) };
      },
    };
    let clock = 0;
    const own = createJobRunner({
      db: t.db,
      handlers: [
        routeHandler(t.db, router, { now: () => Date.now() + clock, standIn: map }),
        standInHandler(t.db, "valhalla", map),
        fillHandler(t.db, "valhalla"),
        routeTickHandler(t.db, "valhalla", { standIn: true }),
      ],
      log: quiet,
    });
    const tick = async () => {
      await t.db.execute(sql`delete from job where kind = 'miles.tick'`);
      await queueRouteTick(t.db);
      await own.runOnce("default");
      while (await own.runOnce("routing")) {}
    };
    const legOf = async (id: string) => (await routeOf(`/v1/trips/${id}`)).legs[1];

    const known = await newTrip(await loadOf(await place(30), await place(31)));
    await tick();
    expect(await legOf(known.id)).toMatchObject({ provider: "valhalla" });

    answer = () => {
      throw new RouterUnavailable("HTTP 429", HOUR);
    };
    // The leg that was refused, at once; one that came while the service is left alone, by the tick.
    const first = await newTrip(await loadOf(await place(32), await place(33), { hazmat: true }));
    while (await own.runOnce("routing")) {}
    const second = await newTrip(await loadOf(await place(34), await place(35)));
    const far = await newTrip(await loadOf(await place(36), await place(37)));
    asked.length = 0;
    await tick();
    await tick();
    expect(asked).toEqual([]);
    expect(mapped).toEqual([33, expect.any(Number), expect.any(Number)]);
    expect(await legOf(first.id)).toMatchObject({
      kind: "road",
      provider: "highways",
      hazmat: "not_checked",
      issue: null,
      miles: 200,
    });
    expect(await legOf(second.id)).toMatchObject({ kind: "road", provider: "highways" });
    expect(await legOf(far.id)).toMatchObject({ kind: "straight", issue: "waiting" });
    expect(await legOf(known.id)).toMatchObject({ provider: "valhalla" });
    // Shown as a suggestion, but nobody is paid by it, or asked to enter it.
    expect(await read(second.id)).toMatchObject({
      loadedMiles: null,
      suggestedMiles: { loaded: 200, status: "pending", review: null },
    });

    answer = () => 300;
    clock += HOUR;
    await t.db.execute(sql`update job set run_after = now() where kind = ${ROUTE_JOB}`);
    // An old answer of the service's own comes after what the map stood in for.
    await t.db
      .update(routeLeg)
      .set({ answeredAt: new Date(Date.now() - 200 * 24 * HOUR) })
      .where(eq(routeLeg.provider, "valhalla"));
    while (await own.runOnce("routing")) {}
    expect(asked.at(-1)?.to.lat).toBe(31);
    expect(asked).toHaveLength(4);
    expect(await legOf(first.id)).toMatchObject({ provider: "valhalla", miles: 300 });
    expect(await read(second.id)).toMatchObject({ loadedMiles: 300, loadedMilesSource: "calculated" });
  });

  it("stands in late, after a map that could not be read, and keeps the service's loaded miles", async () => {
    let broken = true;
    const map: TruckRouter = {
      provider: "highways",
      async route(from, to) {
        if (broken) throw new RouterUnavailable("the highway map: unreadable");
        return { miles: 150, line: [from, to], pace: paceOf([{ miles: 150, seconds: 9_000 }]) };
      },
    };
    const own = createJobRunner({
      db: t.db,
      handlers: [
        routeHandler(t.db, router, { standIn: map }),
        standInHandler(t.db, "valhalla", map),
        fillHandler(t.db, "valhalla"),
        routeTickHandler(t.db, "valhalla", { standIn: true }),
      ],
      log: quiet,
    });
    // The way to the first pickup is refused; the loaded leg is answered.
    const [before, a, b] = [await place(30), await place(32), await place(33)];
    const prior = await newTrip(await loadOf(await place(29), before));
    answer = (_, to) => {
      if (to.lat === 32) throw new RouterUnavailable("HTTP 429", HOUR);
      return 300;
    };
    const made = await newTrip(await loadOf(a, b), { previousTripId: prior.id });
    for (let i = 0; i < 10; i++) {
      await t.db.execute(
        sql`update job set run_after = now() where kind = ${ROUTE_JOB} and status = 'queued'`,
      );
      await own.runOnce("routing");
      if ((await t.db.select().from(routeLeg).where(eq(routeLeg.toLat, 33))).length) break;
    }
    const toPickup = async () => (await routeOf(`/v1/trips/${made.id}`)).legs[0];
    expect(await toPickup()).toMatchObject({ kind: "straight", issue: "waiting" });

    // Queued once, however often the tick looks; and good though the service's
    // turn has come round again, ahead of it in a busy lane.
    const tick = async () => {
      await t.db.execute(sql`delete from job where kind = 'miles.tick'`);
      await queueRouteTick(t.db);
      await own.runOnce("default");
    };
    const queued = () => t.db.select().from(job).where(eq(job.kind, STAND_IN_JOB));
    await routeIfNeeded(t.db, "valhalla");
    await t.db.execute(
      sql`update job set attempts = 1, run_after = now() + interval '1 hour' where kind = ${ROUTE_JOB}`,
    );
    await tick();
    const [one] = await queued();
    await tick();
    expect(await queued()).toMatchObject([{ id: one?.id, runAfter: one?.runAfter }]);
    while (await own.runOnce("routing")) {}
    expect(await toPickup()).toMatchObject({ issue: "waiting" });

    broken = false;
    await tick();
    await t.db.execute(
      sql`update job set run_after = now() + interval '1 millisecond' where kind = ${ROUTE_JOB}`,
    );
    await standInHandler(t.db, "valhalla", map).run({}, {} as never);
    expect(await toPickup()).toMatchObject({ kind: "road", provider: "highways" });
    await fill();
    expect(await read(made.id)).toMatchObject({
      loadedMiles: 300,
      loadedMilesSource: "calculated",
      deadheadMiles: null,
      suggestedMiles: { status: "pending", review: null },
    });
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

  it("asks once for the time of a road answered before times were kept", async () => {
    const [a, b] = [await place(32), await place(33)];
    const made = await newTrip(await loadOf(a, b));
    await route();
    await t.db.update(routeLeg).set({ pace: null });
    // The road stays meanwhile, and another service's is left alone.
    expect((await routeOf(`/v1/trips/${made.id}`)).legs[1]?.kind).toBe("road");
    expect(await routeIfNeeded(t.db, "highways")).toBe(false);
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(true);
    // A load nobody has an answer for goes before a trip that lacks only this.
    await loadOf(b, await place(34));
    asked.length = 0;
    await route();
    expect(asked.map((l) => l.to.lat)).toEqual([34, 33]);
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);
    // One the service gave no time for is not asked for again.
    await t.db.update(routeLeg).set({ pace: [] });
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);
    // Nor is one with no route.
    await t.db.update(routeLeg).set({ pace: null, miles: null, line: null });
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);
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
    expect(office.truck).toMatchObject({ onRoute: true, milesToNextStop: 150, minutesToNextStop: 150 });
    expect(office.legs[1]?.driven?.coordinates.at(-1)).toEqual([-96.7, 32.5]);
    expect((await routeOf(`/v1/loads/${loadId}`)).truck).toEqual(office.truck);
    // The hours plan has the same miles left, whatever miles were entered.
    await ok(send("PATCH", `/v1/trips/${made.id}`, { loadedMiles: 400 }));
    const planned = await ok<{ miles: number }>(send("GET", `/v1/trips/${made.id}/hours-plan`));
    expect(planned.miles).toBe(150);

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

  it("starts a truck's first trip where the truck was seen setting off, and pays no miles for it", async () => {
    await createUser(t, { username: "mi-billing", password: PASSWORD, roles: ["billing"] });
    const billing = (await accessTokenFor(t, "mi-billing")).headers;
    const [a, b] = [await place(33), await place(34)];
    const { id: principalId } = await createUser(t, {
      username: "mi-first",
      password: PASSWORD,
      roles: ["driver"],
    });
    const firstDriver = (await accessTokenFor(t, "mi-first")).headers;
    const driverId = (await ok(send("POST", "/v1/drivers", { name: "Fay", principalId }), 201)).id;
    const truck = await ok(send("POST", "/v1/trucks", { unitNumber: `S${n}` }), 201);
    const made = await newTrip(await loadOf(a, b), { driverId, truckId: truck.id });
    await ok(send("PUT", `/v1/trips/${made.id}/dispatch`));
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: sql`now() - interval '3 hours'`, crewSince: sql`now() - interval '3 hours'` })
      .where(eq(tripTable.id, made.id));
    const seen = (lat: number, ago: string, accuracy: number | null = null) =>
      t.db.execute(sql`
        insert into position (truck_id, recorded_at, lat, lng, accuracy_meters, source, reported_by)
        select ${truck.id}::uuid, now() - ${ago}::interval, ${lat}, -96.8, ${accuracy}::real, 'device', id
        from principal limit 1`);
    const first = async (h?: H) => {
      const r = await routeOf(`/v1/trips/${made.id}`, h);
      return { ...r.legs[0], truck: r.truck };
    };
    // Where it was before the trip says nothing.
    await seen(31, "5 hours");
    asked.length = 0;
    await route();
    expect(asked.map((l) => l.from.lat)).toEqual([33]);
    expect(await first()).toMatchObject({ kind: null, issue: "no_previous_trip", truck: null });

    // Nor does a fix that may be miles off.
    await seen(30, "130 minutes", 40_000);
    await seen(32.0048, "2 hours", 12);
    await seen(32.5, "1 hour");
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(true);
    answer = () => 80;
    await route();
    // To about a kilometer: it may be where a driver lives.
    expect(asked.at(-1)).toMatchObject({ from: { lat: 32, lng: -96.8 }, to: { lat: 33 } });
    // The truck driving on asks for nothing more.
    await seen(32.6, "10 minutes");
    // Nor does an older point that arrives late.
    await seen(31.9, "125 minutes");
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);

    const office = await first();
    expect(office).toMatchObject({ kind: "road", issue: null, progress: "current", miles: 80 });
    expect(office.truck?.minutesToNextStop).toBe(Math.round(office.truck?.milesToNextStop ?? 0));
    expect(office.truck?.milesToNextStop).toBeGreaterThan(20);
    const own = await first(firstDriver);
    expect(own).toMatchObject({ kind: "road", miles: null, truck: office.truck });
    const planned = await ok<{ miles: number }>(send("GET", `/v1/trips/${made.id}/hours-plan`));
    expect(planned.miles).toBeGreaterThan(office.truck?.milesToNextStop ?? 0);
    // Whoever may not see the truck is not told where it was.
    expect(await first(billing)).toMatchObject({ kind: null, issue: "no_previous_trip", truck: null });

    await fill();
    expect(await read(made.id)).toMatchObject({
      deadheadMiles: null,
      suggestedMiles: { deadhead: null, issues: ["no_previous_trip"] },
    });
    // Another crew is not shown where the one before it was.
    await t.db.execute(sql`update trip set crew_since = now() - interval '5 minutes' where id = ${made.id}`);
    expect(await first(firstDriver)).toMatchObject({ kind: null, issue: "no_previous_trip" });

    // Seen by its new crew only after the first stop: that leg is not theirs, nor
    // drawn backwards from where they are.
    const arrived = (ago: string) =>
      t.db.execute(sql`
        update trip_stop set actual_arrival = now() - ${ago}::interval, arrival_source = 'manual'
        where trip_id = ${made.id} and position = (select min(position) from trip_stop where trip_id = ${made.id})`);
    await arrived("20 minutes");
    await seen(33.5, "1 minute");
    expect(await routeIfNeeded(t.db, "valhalla")).toBe(false);
    expect(await first()).toMatchObject({ kind: null, issue: "no_previous_trip", progress: "done" });
    // The crew that drove it still sees it.
    await t.db.execute(sql`update trip set crew_since = dispatched_at where id = ${made.id}`);
    expect(await first(firstDriver)).toMatchObject({ kind: "road", progress: "done" });

    // The road from where a truck was goes when positions as old do.
    const roads = async () =>
      (await t.db.execute(sql`select from_lat from route_leg where to_lat = 33 and from_lat = 32`)).rows
        .length;
    await pruneSeenStarts(t.db, new Date(Date.now() - 3_600_000));
    expect(await roads()).toBe(1);
    await pruneSeenStarts(t.db, new Date(Date.now() + 60_000));
    expect(await roads()).toBe(0);
  });
});
