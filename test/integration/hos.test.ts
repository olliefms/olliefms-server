import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { driverHours, principal, tripStop, trip as tripTable } from "../../src/db/schema/index.js";
import { forgetTunables } from "../../src/tenancy/settings.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const HOUR = 3_600_000;

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Left = { driveMinutes: number; windowMinutes: number; cycleMinutes: number; breakMinutes: number };
type PlanRec = {
  verdict: string;
  notice: string;
  drivers: Array<{ id: string | null; assumedRested: boolean; hoursAtEnd: Left }>;
  after: Array<{ tripId: string; finishAt: string }>;
  startAt: string;
  finishAt: string;
  miles: number;
  drivingMinutes: number;
  leaveBy: string | null;
  stops: Array<{
    tripStopId: string | null;
    name: string | null;
    arriveAt: string;
    departAt: string;
    lateMinutes: number;
    miles: number;
    hoursOnArrival: Left[];
  }>;
  events: Array<{ type: string; from: string; to: string; driver: number | null; stop: number | null }>;
  warnings: Array<{ code: string; message: string }>;
};

let t: TestApp;
let owner: H;
let dispatcher: H;
let billing: H;
let danUser: H;
let eveUser: H;
let dan: Rec;
let eve: Rec;
let customerId: string;
let dallas: string;
let memphis: string;
let nowhere: string;
let n = 0;

const DALLAS = { lat: 32.78, lng: -96.8 };
const MEMPHIS = { lat: 35.15, lng: -90.05 };

beforeAll(async () => {
  t = await testApp();
  for (const [username, role] of [
    ["ho-owner", "owner"],
    ["ho-dispatcher", "dispatcher"],
    ["ho-billing", "billing"],
    ["ho-dan", "driver"],
    ["ho-eve", "driver"],
  ] as const) {
    await createUser(t, { username, password: PASSWORD, roles: [role] });
  }
  owner = (await accessTokenFor(t, "ho-owner")).headers;
  dispatcher = (await accessTokenFor(t, "ho-dispatcher")).headers;
  billing = (await accessTokenFor(t, "ho-billing")).headers;
  await ok(
    send(owner, "POST", "/v1/terminals", { name: "Home", timezone: "America/Chicago", isDefault: true }),
    201,
  );
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Acme" }), 201)).id;
  const place = async (name: string, city: string, state: string, at: object) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city, state },
          timezone: "America/Chicago",
          ...at,
        }),
        201,
      )
    ).id;
  dallas = await place("Dallas DC", "Dallas", "TX", DALLAS);
  memphis = await place("Memphis DC", "Memphis", "TN", MEMPHIS);
  nowhere = await place("Unplaced", "Tulsa", "OK", {});
  const linked = async (name: string, username: string) => {
    const [who] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, username));
    return ok(send(owner, "POST", "/v1/drivers", { name, principalId: who?.id }), 201);
  };
  dan = await linked("Dan", "ho-dan");
  eve = await linked("Eve", "ho-eve");
  danUser = (await accessTokenFor(t, "ho-dan")).headers;
  eveUser = (await accessTokenFor(t, "ho-eve")).headers;
});
afterAll(async () => {
  await t?.stop();
});

function send(h: H, method: string, path: string, body?: unknown, extra: H = {}) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...extra, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok<T = Rec>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (r.status === 204 ? {} : await r.json()) as T;
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const ahead = (hours: number) => ago(-hours);
const FULL = { status: "off_duty", driveMinutes: 660, windowMinutes: 840, cycleMinutes: 4200 };

const freshDriver = async () => {
  n += 1;
  return ok(send(owner, "POST", "/v1/drivers", { name: `Fresh ${n}` }), 201);
};
const enter = (h: H, body: Record<string, unknown>) => send(h, "POST", "/v1/hos/hours", body);
const availableOf = async (h: H, driverId: string) => {
  const page = await ok<{ items: Array<Rec & { driver: Rec; now: Left | null }> }>(
    send(h, "GET", "/v1/hos/available?limit=100"),
  );
  return page.items.find((i) => i.driver.id === driverId);
};
const truckWith = async (driverIds: string[]) => {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `H-${n}` }), 201);
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds }));
  return truck;
};

// Dallas to Memphis, 450 loaded miles unless said otherwise.
async function tripFor(
  driverIds: string[],
  options: {
    pickup?: string;
    delivery?: string;
    from?: string;
    to?: string;
    trip?: Record<string, unknown>;
  } = {},
) {
  const truck = await truckWith(driverIds);
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        {
          type: "pickup",
          facilityId: options.from ?? dallas,
          appointmentStart: options.pickup ?? ahead(2),
        },
        {
          type: "delivery",
          facilityId: options.to ?? memphis,
          appointmentStart: options.delivery ?? ahead(40),
        },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
  const trip = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId: truck.id,
      loadedMiles: 450,
      deadheadMiles: 25,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
      ...options.trip,
    }),
    201,
  );
  return { trip, truck };
}
const planOf = (h: H, id: string, query = "") =>
  ok<PlanRec>(send(h, "GET", `/v1/trips/${id}/hours-plan${query}`));
const codes = (p: PlanRec) => p.warnings.map((w) => w.code);

describe("hours entered", () => {
  it("takes a driver's own, and shows them to the driver and the office", async () => {
    const mine = await ok(
      enter(danUser, { ...FULL, status: "driving", driveMinutes: 400, windowMinutes: 500, asOf: ago(1) }),
      201,
    );
    expect(mine).toMatchObject({ driverId: dan.id, source: "driver", driveMinutes: 400, recapMinutes: [] });
    for (const h of [danUser, dispatcher]) {
      const now = await availableOf(h, dan.id);
      expect(now).toMatchObject({ entered: { id: mine.id }, unusable: null });
      // On duty an hour ago counts as driving ever since.
      expect(now?.now?.driveMinutes).toBeGreaterThanOrEqual(338);
      expect(now?.now?.driveMinutes).toBeLessThanOrEqual(340);
    }
    expect(await availableOf(eveUser, dan.id)).toBeUndefined();
    const listed = await ok<{ items: Rec[] }>(send(eveUser, "GET", `/v1/hos/hours?driverId=${dan.id}`));
    expect(listed.items).toEqual([]);
  });

  it("lets a driver enter only their own, and the office anyone's", async () => {
    await refused(enter(eveUser, { ...FULL, driverId: dan.id }), 409, "driver-unavailable");
    await refused(enter(dispatcher, FULL), 400, "validation");
    const theirs = await ok(enter(dispatcher, { ...FULL, driverId: eve.id, notes: "By phone" }), 201);
    expect(theirs).toMatchObject({ driverId: eve.id, source: "office", notes: "By phone" });
    await refused(enter(billing, { ...FULL, driverId: eve.id }), 403, "insufficient_scope");
    await refused(send(billing, "GET", "/v1/hos/available"), 403, "insufficient_scope");
  });

  it("lets a truck's device enter hours for a driver seated in it", async () => {
    const a = await freshDriver();
    const b = await freshDriver();
    const truck = await truckWith([a.id]);
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    expect(await ok(enter(headers, FULL), 201)).toMatchObject({ driverId: a.id, source: "device" });
    await refused(enter(headers, { ...FULL, driverId: b.id }), 409, "driver-unavailable");
    // With two seated it has to say which.
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [a.id, b.id] }));
    await refused(enter(headers, FULL), 400, "validation");
    await ok(enter(headers, { ...FULL, driverId: b.id }), 201);
    const seen = await ok<{ items: Array<{ driver: Rec }> }>(send(headers, "GET", "/v1/hos/available"));
    expect(seen.items.map((i) => i.driver.id).sort()).toEqual([a.id, b.id].sort());
  });

  it("refuses times and amounts that can't be, and an archived or unknown driver", async () => {
    const who = await freshDriver();
    const post = (extra: object) => enter(dispatcher, { ...FULL, driverId: who.id, ...extra });
    await refused(post({ asOf: ahead(1) }), 400, "validation");
    await refused(post({ asOf: ago(24 * 31) }), 400, "validation");
    await refused(post({ driveMinutes: 661 }), 400, "validation");
    await refused(post({ status: "driving", restingSince: ago(2) }), 400, "validation");
    await refused(post({ asOf: ago(3), restingSince: ago(2) }), 400, "validation");
    await refused(post({ driverId: "019b0000-0000-7000-8000-000000000000" }), 409, "driver-unavailable");
    await refused(post({ driverId: "nope" }), 400, "validation");
    await refused(post({ restingSince: "0000-01-01T00:00:00Z" }), 400, "validation");
    // Ten hours used can't give back more than ten.
    await refused(post({ cycleMinutes: 3600, recapMinutes: [600, 60] }), 400, "validation");
    await ok(post({ cycleMinutes: 3600, recapMinutes: [540, 60] }), 201);
    await ok(send(owner, "PATCH", `/v1/drivers/${who.id}`, { archived: true }));
    await refused(post({}), 409, "driver-unavailable");
    expect(await availableOf(dispatcher, who.id)).toBeUndefined();
  });

  it("answers a repeated Idempotency-Key once", async () => {
    const who = await freshDriver();
    const key = { "idempotency-key": `hos-${who.id}` };
    const body = { ...FULL, driverId: who.id };
    const first = await ok(send(dispatcher, "POST", "/v1/hos/hours", body, key), 201);
    expect((await ok(send(dispatcher, "POST", "/v1/hos/hours", body, key), 201)).id).toBe(first.id);
    const rows = await t.db.select().from(driverHours).where(eq(driverHours.driverId, who.id));
    expect(rows).toHaveLength(1);
  });

  it("counts the latest asOf, not the last entered, and says why hours can't be used", async () => {
    const who = await freshDriver();
    expect(await availableOf(dispatcher, who.id)).toMatchObject({ now: null, unusable: "none" });
    await ok(enter(dispatcher, { ...FULL, driverId: who.id, status: "on_duty", asOf: ago(20) }), 201);
    expect(await availableOf(dispatcher, who.id)).toMatchObject({ now: null, unusable: "too_old" });
    const newer = await ok(
      enter(dispatcher, { ...FULL, driverId: who.id, driveMinutes: 60, windowMinutes: 90, asOf: ago(11) }),
      201,
    );
    await ok(enter(dispatcher, { ...FULL, driverId: who.id, status: "driving", asOf: ago(15) }), 201);
    // Off duty eleven hours: a full day again.
    expect(await availableOf(dispatcher, who.id)).toMatchObject({
      entered: { id: newer.id },
      now: { driveMinutes: 660, windowMinutes: 840 },
    });
    const listed = await ok<{ items: Rec[]; nextCursor: string }>(
      send(dispatcher, "GET", `/v1/hos/hours?driverId=${who.id}&limit=2`),
    );
    expect(listed.items).toHaveLength(2);
    const rest = await ok<{ items: Rec[] }>(
      send(dispatcher, "GET", `/v1/hos/hours?driverId=${who.id}&limit=2&cursor=${listed.nextCursor}`),
    );
    expect(rest.items).toHaveLength(1);
  });

  it("journals entries to those who may read them", async () => {
    const entry = await ok(enter(danUser, FULL), 201);
    const seen = async (h: H) =>
      (await ok<{ items: Rec[] }>(send(h, "GET", `/v1/events?entityId=${entry.id}`))).items.length;
    expect(await seen(owner)).toBe(1);
    expect(await seen(dispatcher)).toBe(1);
    expect(await seen(billing)).toBe(0);
  });

  it("holds the hours to the fleet's cycle", async () => {
    const setting = async (...argv: string[]) => {
      expect((await cli(t, ["tenant", "settings", ...argv])).code).toBe(0);
      forgetTunables();
    };
    await setting("set", "HOS_CYCLE", "60_7");
    try {
      await refused(enter(danUser, { ...FULL, cycleMinutes: 3601 }), 400, "validation");
      await ok(enter(danUser, { ...FULL, cycleMinutes: 3600 }), 201);
    } finally {
      await setting("unset", "HOS_CYCLE");
    }
  });
});

describe("planning stops that are not a trip", () => {
  it("plans a rested driver with neither a driver nor hours, and never says on time for one", async () => {
    const p = await ok<PlanRec>(
      send(dispatcher, "POST", "/v1/hos/plan", {
        averageSpeedMph: 50,
        stops: [{ name: "Far", miles: 1000, serviceMinutes: 60, appointmentStart: ahead(60) }],
      }),
    );
    expect(p).toMatchObject({ verdict: "unknown", miles: 1000, drivingMinutes: 1200 });
    expect(p.events.filter((e) => e.type === "rest")).toHaveLength(1);
    expect(p.events.filter((e) => e.type === "break").length).toBeGreaterThanOrEqual(1);
    expect(p.leaveBy).not.toBeNull();
    expect(p.notice).toContain("not a record of duty status");
  });

  it("plans with hours given, on time or late", async () => {
    const plan = (hours: object, due: string) =>
      ok<PlanRec>(
        send(dispatcher, "POST", "/v1/hos/plan", {
          hours: { ...FULL, ...hours },
          averageSpeedMph: 50,
          stops: [{ miles: 200, appointmentStart: due }],
        }),
      );
    expect((await plan({}, ahead(6))).verdict).toBe("on_time");
    const short = await plan({ status: "on_duty", driveMinutes: 60, windowMinutes: 120 }, ahead(6));
    expect(short.verdict).toBe("late");
    expect(short.leaveBy).toBeNull();
    expect(short.stops[0]?.lateMinutes).toBeGreaterThan(500);
    expect(await t.db.select().from(driverHours).where(eq(driverHours.driveMinutes, 60))).not.toContainEqual(
      expect.objectContaining({ windowMinutes: 120 }),
    );
  });

  it("refuses what it can't plan, and another driver's hours", async () => {
    const stops = [{ miles: 10 }];
    const post = (h: H, body: object) => send(h, "POST", "/v1/hos/plan", { stops, ...body });
    await refused(post(dispatcher, { hours: FULL, driverId: dan.id }), 400, "validation");
    await refused(post(dispatcher, { startAt: ago(2) }), 400, "validation");
    await refused(post(dispatcher, { startAt: ahead(24 * 15) }), 400, "validation");
    await refused(post(eveUser, { driverId: dan.id }), 409, "driver-unavailable");
    await refused(post(billing, {}), 403, "insufficient_scope");
    await refused(
      post(dispatcher, { stops: Array.from({ length: 50 }, () => ({ miles: 10_000 })) }),
      409,
      "hours-plan",
    );
    expect((await ok<PlanRec>(post(danUser, { driverId: dan.id }))).drivers[0]?.id).toBe(dan.id);
  });
});

describe("planning a trip", () => {
  it("shows arrival times and the hours left on arrival, to its driver too", async () => {
    await ok(enter(danUser, FULL), 201);
    const { trip } = await tripFor([dan.id]);
    for (const h of [dispatcher, danUser]) {
      const p = await planOf(h, trip.id, "?averageSpeedMph=50");
      expect(p).toMatchObject({ verdict: "on_time", miles: 475, drivingMinutes: 570 });
      expect(p.stops).toHaveLength(2);
      expect(p.stops[0]).toMatchObject({ name: "Dallas DC", miles: 25, lateMinutes: 0 });
      // 25 miles at 50 mph out of 11 hours.
      expect(p.stops[0]?.hoursOnArrival[0]?.driveMinutes).toBe(630);
      expect(p.stops[1]?.hoursOnArrival[0]?.driveMinutes).toBe(90);
      expect(p.events.map((e) => e.type)).toContain("pre_trip");
      expect(p.leaveBy).not.toBeNull();
      expect(p.warnings).toEqual([]);
    }
    await refused(send(eveUser, "GET", `/v1/trips/${trip.id}/hours-plan`), 404, "not-found");
    await refused(send(billing, "GET", `/v1/trips/${trip.id}/hours-plan`), 403, "insufficient_scope");
    await refused(send(dispatcher, "GET", "/v1/trips/nope/hours-plan"), 404, "not-found");
    // Nothing is kept: the trip is as it was.
    expect((await ok(send(owner, "GET", `/v1/trips/${trip.id}`))).updatedAt).toBe(trip.updatedAt);
  });

  it("needs the trip and its stops, not the hours alone", async () => {
    const { trip } = await tripFor([dan.id]);
    const only = (await accessTokenFor(t, "ho-owner", ["hos:read"])).headers;
    await refused(send(only, "GET", `/v1/trips/${trip.id}/hours-plan`), 403, "insufficient_scope");
  });

  it("says unknown without hours, and warns", async () => {
    const who = await freshDriver();
    const { trip } = await tripFor([who.id]);
    const p = await planOf(dispatcher, trip.id);
    expect(p.verdict).toBe("unknown");
    expect(p.drivers[0]?.assumedRested).toBe(true);
    expect(codes(p)).toContain("no_hours");
    const { trip: empty } = await tripFor([]);
    expect(codes(await planOf(dispatcher, empty.id))).toContain("no_driver");
  });

  it("estimates miles from coordinates, and refuses without them", async () => {
    const who = await freshDriver();
    const bare = { loadedMiles: null, deadheadMiles: null };
    const { trip } = await tripFor([who.id], { trip: bare });
    const p = await planOf(dispatcher, trip.id);
    // About 420 miles in a straight line, and a fifth more by road.
    expect(p.miles).toBeGreaterThan(480);
    expect(p.miles).toBeLessThan(530);
    expect(codes(p)).toEqual(expect.arrayContaining(["miles_estimated", "miles_unknown"]));
    const { trip: lost } = await tripFor([who.id], { to: nowhere, trip: bare });
    await refused(send(dispatcher, "GET", `/v1/trips/${lost.id}/hours-plan`), 409, "hours-plan");
  });

  it("plans one under way from where its truck is, and not from a later start", async () => {
    const who = await freshDriver();
    const { trip, truck } = await tripFor([who.id], { pickup: ago(5), delivery: ahead(20) });
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: new Date(ago(6)) })
      .where(eq(tripTable.id, trip.id));
    const [first] = trip.stops as Rec[];
    await ok(
      send(dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${first?.id}`, {
        actualArrival: ago(5),
        actualDeparture: ago(3),
      }),
    );
    const guess = await planOf(dispatcher, trip.id, "?averageSpeedMph=50");
    expect(codes(guess)).toContain("progress_estimated");
    expect(guess.miles).toBeGreaterThan(298);
    expect(guess.miles).toBeLessThan(301);
    // Halfway there, by its last position.
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    await ok(
      send(headers, "POST", "/v1/positions", {
        positions: [
          {
            recordedAt: ago(0.1),
            lat: (DALLAS.lat + MEMPHIS.lat) / 2,
            lng: (DALLAS.lng + MEMPHIS.lng) / 2,
          },
        ],
      }),
    );
    const p = await planOf(dispatcher, trip.id);
    expect(codes(p)).not.toContain("progress_estimated");
    expect(p.miles).toBeGreaterThan(215);
    expect(p.miles).toBeLessThan(235);
    expect(p.stops).toHaveLength(1);
    expect(p.leaveBy).toBeNull();
    await refused(
      send(dispatcher, "GET", `/v1/trips/${trip.id}/hours-plan?startAt=${encodeURIComponent(ahead(3))}`),
      409,
      "hours-plan",
    );
  });

  it("starts after the trip its driver is on, and stops saying anything once it is over", async () => {
    const who = await freshDriver();
    await ok(enter(dispatcher, { ...FULL, driverId: who.id }), 201);
    const { trip: a, truck } = await tripFor([who.id], { delivery: ahead(30) });
    await ok(send(dispatcher, "PUT", `/v1/trips/${a.id}/dispatch`));
    const load = await ok(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: [
          { type: "pickup", facilityId: memphis, appointmentStart: ahead(60) },
          { type: "delivery", facilityId: dallas, appointmentStart: ahead(90) },
        ],
        rateItems: [{ type: "linehaul", amount: 1000 }],
      }),
      201,
    );
    const b = await ok(
      send(dispatcher, "POST", "/v1/trips", {
        truckId: truck.id,
        loadedMiles: 450,
        stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
      }),
      201,
    );
    const p = await planOf(dispatcher, b.id);
    expect(p.after).toMatchObject([{ tripId: a.id }]);
    expect(p.startAt).toBe(p.after[0]?.finishAt);
    expect(Date.parse(p.startAt)).toBeGreaterThan(Date.now() + 9 * HOUR);
    expect(p.stops).toHaveLength(2);
    expect(p.miles).toBe(450);
    expect(p.events.every((e) => e.stop === null || e.stop >= 0)).toBe(true);
    await ok(send(dispatcher, "PUT", `/v1/trips/${b.id}/cancellation`, { reason: "no_driver_available" }));
    await refused(send(dispatcher, "GET", `/v1/trips/${b.id}/hours-plan`), 409, "trip-state");
  });

  it("no longer trusts a rest once a stop is reached after it", async () => {
    const who = await freshDriver();
    await ok(enter(dispatcher, { ...FULL, driverId: who.id, asOf: ago(12) }), 201);
    const { trip } = await tripFor([who.id], { pickup: ago(4) });
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    const [first] = trip.stops as Rec[];
    const at = (values: object) =>
      t.db
        .update(tripStop)
        .set(values)
        .where(eq(tripStop.id, first?.id as string));
    await at({ actualArrival: new Date(ago(4)), arrivalSource: "manual" });
    expect(await availableOf(dispatcher, who.id)).toMatchObject({ now: null, unusable: "moved_since" });
  });

  const hoursFor = (who: Rec, extra: object = {}) =>
    ok(enter(dispatcher, { ...FULL, driverId: who.id, ...extra }), 201);
  const dispatched = async (trip: Rec) => {
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: new Date(ago(40)) })
      .where(eq(tripTable.id, trip.id));
  };
  // The first stop's times, as a person entered them.
  const firstStop = (trip: Rec, arrival: string, departure?: string) =>
    ok(
      send(dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${(trip.stops as Rec[])[0]?.id}`, {
        actualArrival: arrival,
        ...(departure ? { actualDeparture: departure } : {}),
      }),
    );

  it("ends a rest at a departure, however soon after it was entered", async () => {
    const who = await freshDriver();
    await hoursFor(who, { asOf: ago(7.2), restingSince: ago(18) });
    const { trip } = await tripFor([who.id], { pickup: ago(18), delivery: ahead(6) });
    await dispatched(trip);
    await firstStop(trip, ago(18), ago(7));
    const now = (await availableOf(dispatcher, who.id))?.now;
    expect(now?.driveMinutes).toBeGreaterThanOrEqual(239);
    expect(now?.driveMinutes).toBeLessThanOrEqual(241);
  });

  it("does not count miles driven while the driver is at rest, nor call a guess on time", async () => {
    const who = await freshDriver();
    const { trip } = await tripFor([who.id], {
      pickup: ago(16),
      delivery: ahead(20),
      trip: { loadedMiles: 600 },
    });
    await dispatched(trip);
    await firstStop(trip, ago(16), ago(15));
    await hoursFor(who, { status: "sleeper", asOf: ago(9), restingSince: ago(10) });
    const p = await planOf(dispatcher, trip.id, "?averageSpeedMph=50");
    // Five hours at 50 mph before the rest.
    expect(p.miles).toBeGreaterThan(348);
    expect(p.miles).toBeLessThan(352);
    expect(p.verdict).toBe("unknown");
  });

  it("takes a truck driving to its first stop as inspected, once its positions show it", async () => {
    const who = await freshDriver();
    const { trip, truck } = await tripFor([who.id], { pickup: ahead(4), delivery: ahead(30) });
    await dispatched(trip);
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: new Date(ago(1)), crewSince: new Date(ago(1)) })
      .where(eq(tripTable.id, trip.id));
    await hoursFor(who, { asOf: ago(1.2), restingSince: ago(12) });
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    // Miles south of the pickup.
    const at = (hours: number, miles: number, more = {}) =>
      ok(
        send(headers, "POST", "/v1/positions", {
          positions: [{ recordedAt: ago(hours), lat: DALLAS.lat - miles / 69.1, lng: DALLAS.lng, ...more }],
        }),
      );
    const minutesAway = async () => {
      const p = await planOf(dispatcher, trip.id, "?averageSpeedMph=50");
      const first = p.events[0]?.type;
      return {
        first,
        leaves: p.leaveBy !== null,
        away: Math.round((Date.parse(p.stops[0]?.arriveAt ?? "") - Date.now()) / 60_000),
      };
    };
    // Still where it was at dispatch: a quarter of an hour's inspection, then 29 minutes for 20 miles and a fifth.
    await at(0.9, 20);
    await at(0.8, 20.1);
    expect(await minutesAway()).toEqual({ first: "pre_trip", leaves: true, away: 44 });
    // A poor fix a few miles off is no sign of it.
    await at(0.7, 17, { accuracyMeters: 8000 });
    expect((await minutesAway()).first).toBe("pre_trip");
    await at(0.1, 10);
    expect(await minutesAway()).toEqual({ first: "drive", leaves: false, away: 14 });
    await at(0.01, 1);
    expect(await minutesAway()).toEqual({ first: "drive", leaves: false, away: 1 });
    // Its driver was entered as at rest, and has driven since.
    const p = await planOf(dispatcher, trip.id);
    expect(codes(p)).toContain("truck_moved");
    expect(p.verdict).toBe("unknown");
    // What the truck did before it had this driver says nothing.
    await t.db.update(tripTable).set({ crewSince: new Date() }).where(eq(tripTable.id, trip.id));
    expect((await minutesAway()).first).toBe("pre_trip");
  });

  it("takes a truck inside its next stop's fence as there, before the arrival is confirmed", async () => {
    const who = await freshDriver();
    const { trip, truck } = await tripFor([who.id], { pickup: ago(1), delivery: ahead(30) });
    await dispatched(trip);
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: new Date(ago(0.5)), crewSince: new Date(ago(0.5)) })
      .where(eq(tripTable.id, trip.id));
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    const at = (hours: number, miles: number) =>
      ok(
        send(headers, "POST", "/v1/positions", {
          positions: [{ recordedAt: ago(hours), lat: DALLAS.lat - miles / 69.1, lng: DALLAS.lng }],
        }),
      );
    const plan = async () => {
      const p = await planOf(dispatcher, trip.id);
      const away = Math.abs(Math.round((Date.parse(p.stops[0]?.arriveAt ?? "") - Date.now()) / 60_000));
      return { away, miles: p.stops[0]?.miles, leaves: p.leaveBy !== null, first: p.events[0]?.type };
    };
    // Dispatched under a mile away, just outside the fence: no sign yet that it set off.
    await at(0.4, 0.6);
    expect(await plan()).toMatchObject({ first: "pre_trip", away: 16 });
    await at(0.01, 0.1);
    expect(await plan()).toEqual({ first: "service", away: 0, miles: 0, leaves: false });
    // It may still be planned from later: nothing says it has set off.
    const later = `/v1/trips/${trip.id}/hours-plan?startAt=${encodeURIComponent(ahead(2))}`;
    await ok(send(dispatcher, "GET", later));
    // Someone said it is not there, which pauses the fence.
    const stop = `/v1/trips/${trip.id}/stops/${(trip.stops as Rec[])[0]?.id}`;
    await ok(send(dispatcher, "PATCH", stop, { geofencePaused: true }));
    expect(await plan()).toMatchObject({ first: "pre_trip", away: 15, miles: 0.1 });
  });

  it("plans no inspection between stops for a truck that drove to the one it is at", async () => {
    const who = await freshDriver();
    const { trip, truck } = await tripFor([who.id], { pickup: ago(5), delivery: ahead(30) });
    await dispatched(trip);
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: new Date(ago(3)), crewSince: new Date(ago(3)) })
      .where(eq(tripTable.id, trip.id));
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    await firstStop(trip, ago(0.2));
    const types = async () => (await planOf(dispatcher, trip.id)).events.slice(0, 2).map((e) => e.type);
    expect(await types()).toEqual(["service", "pre_trip"]);
    const near = (hours: number, miles: number) => ({
      recordedAt: ago(hours),
      lat: DALLAS.lat - miles / 69.1,
      lng: DALLAS.lng,
    });
    await ok(send(headers, "POST", "/v1/positions", { positions: [near(1, 30), near(0.1, 0)] }));
    expect(await types()).toEqual(["service", "drive"]);
    // Another crew's, or here long enough to have rested: inspected again.
    await t.db.update(tripTable).set({ crewSince: new Date() }).where(eq(tripTable.id, trip.id));
    expect(await types()).toEqual(["service", "pre_trip"]);
    await t.db
      .update(tripTable)
      .set({ crewSince: new Date(ago(9)), dispatchedAt: new Date(ago(9)) })
      .where(eq(tripTable.id, trip.id));
    await firstStop(trip, ago(8));
    expect((await planOf(dispatcher, trip.id)).events.map((e) => e.type)).toContain("pre_trip");
    await firstStop(trip, ago(0.2));
    expect(await types()).toEqual(["service", "drive"]);
    // At rest since.
    await hoursFor(who, { asOf: ago(0.05), restingSince: ago(0.1) });
    expect(await types()).toEqual(["service", "pre_trip"]);
  });

  it("takes one position at speed as under way", async () => {
    const who = await freshDriver();
    const { trip, truck } = await tripFor([who.id], { pickup: ahead(4), delivery: ahead(30) });
    await dispatched(trip);
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    const report = (hours: number, speedMph: number) =>
      ok(
        send(headers, "POST", "/v1/positions", {
          positions: [{ recordedAt: ago(hours), lat: DALLAS.lat - 0.1, lng: DALLAS.lng, speedMph }],
        }),
      );
    await t.db
      .update(tripTable)
      .set({ crewSince: new Date(ago(1)) })
      .where(eq(tripTable.id, trip.id));
    await report(0.1, 0);
    expect((await planOf(dispatcher, trip.id)).events[0]?.type).toBe("pre_trip");
    await report(0.01, 55);
    expect((await planOf(dispatcher, trip.id)).events[0]?.type).toBe("drive");
  });

  it("doubts a rest when the truck has moved since", async () => {
    const who = await freshDriver();
    const { trip, truck } = await tripFor([who.id], { pickup: ago(12), delivery: ahead(30) });
    await dispatched(trip);
    await firstStop(trip, ago(12), ago(11.5));
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    const at = (hours: number, lng: number) => ({ recordedAt: ago(hours), lat: 33, lng });
    const report = (...positions: object[]) => ok(send(headers, "POST", "/v1/positions", { positions }));
    await report(at(9, -95), at(1, -95.01));
    await hoursFor(who, { asOf: ago(8.5) });
    expect((await planOf(dispatcher, trip.id)).verdict).toBe("on_time");
    await report(at(0.2, -94));
    const p = await planOf(dispatcher, trip.id);
    expect(codes(p)).toContain("truck_moved");
    expect(p.verdict).toBe("unknown");
  });

  it("plans a team, a sleeper's rest standing while the other is on duty", async () => {
    const a = await freshDriver();
    const b = await freshDriver();
    const { trip } = await tripFor([a.id, b.id], { pickup: ago(6), delivery: ahead(20) });
    await dispatched(trip);
    await hoursFor(a, { status: "driving", asOf: ago(5) });
    await hoursFor(b, { status: "sleeper", asOf: ago(5) });
    await firstStop(trip, ago(4), ago(3));
    expect((await availableOf(dispatcher, b.id))?.now?.driveMinutes).toBe(660);
    const p = await planOf(dispatcher, trip.id);
    expect(p.drivers.map((d) => [d.id, d.assumedRested])).toEqual([
      [a.id, false],
      [b.id, false],
    ]);
    // Alone at the wheel, their own stop times count.
    await hoursFor(a, { status: "off_duty", asOf: ago(4.9) });
    expect((await availableOf(dispatcher, b.id))?.now).toBeNull();
    // Being on duty later does not explain those stops.
    await hoursFor(a, { status: "driving", asOf: ago(0.5) });
    expect(await availableOf(dispatcher, b.id)).toMatchObject({ now: null, unusable: "moved_since" });
  });

  it("plans an earlier trip with its own driver, and hides it from who can't read it", async () => {
    const solo = await freshDriver();
    await hoursFor(solo);
    await ok(enter(eveUser, FULL), 201);
    const long = { loadedMiles: 1000, deadheadMiles: 0 };
    const { trip: a, truck } = await tripFor([solo.id], { delivery: ahead(50), trip: long });
    await ok(send(dispatcher, "PUT", `/v1/trips/${a.id}/dispatch`));
    const alone = await planOf(dispatcher, a.id);
    const { trip: b } = await tripFor([solo.id, eve.id], {
      pickup: ahead(60),
      delivery: ahead(120),
      trip: { truckId: truck.id, driverId: solo.id, coDriverId: eve.id },
    });
    const p = await planOf(dispatcher, b.id);
    expect(p.after).toMatchObject([{ tripId: a.id, tripNumber: a.tripNumber }]);
    const apart = Date.parse(p.after[0]?.finishAt as string) - Date.parse(alone.finishAt);
    expect(Math.abs(apart)).toBeLessThan(5 * 60_000);
    const hers = await planOf(eveUser, b.id);
    expect(hers.after).toMatchObject([{ tripId: null, tripNumber: null }]);
    expect(JSON.stringify(hers)).not.toContain(a.tripNumber as string);
  });

  it("does not say on time while a co-driver or the truck is on a trip it does not wait for", async () => {
    const [a, b, c] = [await freshDriver(), await freshDriver(), await freshDriver()];
    for (const who of [a, b, c]) await hoursFor(who);
    const { trip: other, truck } = await tripFor([b.id]);
    await ok(send(dispatcher, "PUT", `/v1/trips/${other.id}/dispatch`));
    const { trip: team } = await tripFor([a.id, b.id]);
    const { trip: sameTruck } = await tripFor([c.id], { trip: { truckId: truck.id, driverId: c.id } });
    const first = await planOf(dispatcher, team.id);
    expect(first).toMatchObject({ verdict: "unknown", after: [] });
    expect(codes(first)).toContain("busy_elsewhere");
    // The truck's own next trip waits for it, or says it does not.
    const second = await planOf(dispatcher, sameTruck.id);
    expect(second.after.length > 0 || codes(second).includes("busy_elsewhere")).toBe(true);
  });

  it("doubts the rest before dispatch too, and starts the chain at the trip under way", async () => {
    const who = await freshDriver();
    const { trip: a, truck } = await tripFor([who.id]);
    const next = (previousTripId: string) =>
      tripFor([who.id], {
        pickup: ahead(80),
        delivery: ahead(120),
        trip: { truckId: truck.id, driverId: who.id, previousTripId },
      });
    const { trip: b } = await next(a.id);
    const { trip: c } = await next(b.id);
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    const at = (hours: number, lng: number) => ({ recordedAt: ago(hours), lat: 33, lng });
    await ok(send(headers, "POST", "/v1/positions", { positions: [at(9, -95), at(0.2, -93)] }));
    await hoursFor(who, { asOf: ago(8.5) });
    expect(codes(await planOf(dispatcher, a.id))).toContain("truck_moved");
    expect((await planOf(dispatcher, c.id)).after.map((x) => x.tripId)).toEqual([a.id, b.id]);
    await ok(send(dispatcher, "PUT", `/v1/trips/${b.id}/dispatch`));
    expect((await planOf(dispatcher, c.id)).after.map((x) => x.tripId)).toEqual([b.id]);
  });

  it("checks each trip's own truck, and an earlier stop not booked yet", async () => {
    const [d, e] = [await freshDriver(), await freshDriver()];
    await hoursFor(d);
    const { trip: out, truck } = await tripFor([e.id]);
    await dispatched(out);
    const { trip: a } = await tripFor([d.id]);
    const { trip: b } = await tripFor([d.id], {
      pickup: ahead(70),
      delivery: ahead(110),
      trip: { truckId: truck.id, driverId: d.id, previousTripId: a.id },
    });
    const p = await planOf(dispatcher, b.id);
    expect(p.after).toMatchObject([{ tripId: a.id }]);
    expect(p.verdict).toBe("unknown");
    expect(codes(p)).toContain("busy_elsewhere");
  });

  it("gives no latest start when the way to the first stop is unknown", async () => {
    const who = await freshDriver();
    await hoursFor(who);
    const { trip } = await tripFor([who.id], { trip: { deadheadMiles: null } });
    expect(await planOf(dispatcher, trip.id)).toMatchObject({ verdict: "unknown", leaveBy: null });
  });

  it("shows a truck device its own trip's plan", async () => {
    const who = await freshDriver();
    const { trip, truck } = await tripFor([who.id]);
    const { trip: other } = await tripFor([(await freshDriver()).id]);
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    expect((await planOf(headers, trip.id)).drivers[0]?.id).toBe(who.id);
    await refused(send(headers, "GET", `/v1/trips/${other.id}/hours-plan`), 404, "not-found");
  });

  it("uses a facility's usual time once it has three stops there", async () => {
    const who = await freshDriver();
    const place = async (name: string) =>
      (
        await ok(
          send(owner, "POST", "/v1/facilities", {
            name,
            address: { line1: "1 Main St", city: "Memphis", state: "TN" },
            timezone: "America/Chicago",
            ...MEMPHIS,
          }),
          201,
        )
      ).id;
    const quick = await place("Quick Dock");
    for (let i = 0; i < 3; i++) {
      const { trip } = await tripFor([(await freshDriver()).id], { from: quick, pickup: ago(30) });
      await dispatched(trip);
      await firstStop(trip, ago(29), ago(28.5));
    }
    const { trip } = await tripFor([who.id], { from: quick, pickup: ahead(3) });
    const p = await planOf(dispatcher, trip.id);
    const service = p.events.find((e) => e.type === "service");
    expect(Date.parse(service?.to as string) - Date.parse(service?.from as string)).toBe(HOUR / 2);
  });

  it("warns at dispatch when the hours can't make it, and dispatches all the same", async () => {
    const who = await freshDriver();
    await ok(
      enter(dispatcher, {
        ...FULL,
        driverId: who.id,
        status: "on_duty",
        driveMinutes: 60,
        windowMinutes: 90,
      }),
      201,
    );
    const { trip } = await tripFor([who.id], { delivery: ahead(12) });
    const sent = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    expect(sent.status).toBe("dispatched");
    expect((sent.warnings as string[]).filter((w) => w.startsWith("Hours of service:"))).toHaveLength(1);
    // Without hours nothing is said.
    const { trip: quiet } = await tripFor([(await freshDriver()).id], { delivery: ahead(5) });
    const other = await ok(send(dispatcher, "PUT", `/v1/trips/${quiet.id}/dispatch`));
    expect(((other.warnings ?? []) as string[]).filter((w) => w.startsWith("Hours of service:"))).toEqual([]);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/hos/hours");
  await expectPages(t.app, owner, "/v1/hos/available");
});
