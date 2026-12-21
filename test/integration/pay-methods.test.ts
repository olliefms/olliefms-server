import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events, principal } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type StopRec = { id: string; position: number; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;
let customerId: string;
let fortWorth: string; // America/Chicago
let fairburn: string; // America/New_York
let atlanta: string; // America/New_York
let terminalId: string;
let dan: Rec; // linked to tr-driver
let eve: Rec; // linked to tr-other
let n = 0;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "tr-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "tr-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "tr-driver", password: PASSWORD, roles: ["driver"] });
  await createUser(t, { username: "tr-other", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "tr-owner")).headers;
  dispatcher = (await accessTokenFor(t, "tr-dispatcher")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Landstar Dedicated" }), 201)).id;
  const place = async (name: string, city: string, state: string, timezone: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city, state },
          lat: 33,
          lng: -90,
          timezone,
        }),
        201,
      )
    ).id;
  fortWorth = await place("Google Fort Worth", "Fort Worth", "TX", "America/Chicago");
  fairburn = await place("Nefab", "Fairburn", "GA", "America/New_York");
  atlanta = await place("Pilot Atlanta", "Atlanta", "GA", "America/New_York");
  terminalId = (
    await ok(
      send(owner, "POST", "/v1/terminals", {
        name: "Home",
        timezone: "America/Chicago",
        isDefault: true,
        payRates: { loadedRatePerMile: 0.6, deadheadRatePerMile: 0.4, extraStopFee: 50 },
      }),
      201,
    )
  ).id;
  const principalOf = async (username: string) =>
    (await t.db.select({ id: principal.id }).from(principal).where(eq(principal.username, username)))[0]?.id;
  dan = await ok(
    send(owner, "POST", "/v1/drivers", {
      name: "Dan Driver",
      principalId: await principalOf("tr-driver"),
      terminalId,
      payRates: { loadedRatePerMile: 0.65, detentionRatePerHour: 20, freeDwellMinutes: 120 },
    }),
    201,
  );
  eve = await ok(
    send(owner, "POST", "/v1/drivers", { name: "Eve Other", principalId: await principalOf("tr-other") }),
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
  return r.status === 204 ? ({} as Rec) : ((await r.json()) as Rec);
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

const stopsOf = (r: Rec) => r.stops as StopRec[];

// A load from Fort Worth to Fairburn, the pickup two hours ago.
async function newLoad(extra: Record<string, unknown> = {}) {
  return ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      specialInstructions: "Call 30 minutes out.",
      notes: "Office only.",
      stops: [
        { type: "pickup", facilityId: fortWorth, appointmentStart: "2026-12-04T15:00", reference: "PU-1" },
        { type: "delivery", facilityId: fairburn, appointmentStart: "2026-12-05T09:00", label: "Bldg 1A" },
      ],
      rateItems: [{ type: "linehaul", amount: 2000 }],
      ...extra,
    }),
    201,
  );
}

// A truck with drivers seated and a trailer hooked.
async function rig(driverIds: string[]) {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `T-${n}` }), 201);
  const trailer = await ok(
    send(owner, "POST", "/v1/trailers", { unitNumber: `TR-${n}`, type: "dry_van" }),
    201,
  );
  if (driverIds.length) await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds }));
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/trailers`, { trailerIds: [trailer.id] }));
  return { truck, trailer };
}

const stop = (h: H, trip: Rec, i: number, body: Record<string, unknown>) =>
  send(h, "PATCH", `/v1/trips/${trip.id}/stops/${stopsOf(trip)[i]?.id}`, body);

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

describe("pay methods (settlements ST2 to ST4)", () => {
  const payOf = (trip: Rec) => (trip.pay as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
  const newDriver = async (payRates: Record<string, unknown>) => {
    n += 1;
    return (await ok(send(owner, "POST", "/v1/drivers", { name: `Pay ${n}`, terminalId, payRates }), 201)).id;
  };
  const tripFor = async (driverId: string, stops: unknown[], extra: Record<string, unknown> = {}) =>
    ok(
      send(owner, "POST", "/v1/trips", {
        truckId: (await rig([])).truck.id,
        driverId,
        stops,
        ...extra,
      }),
      201,
    );

  it("refuses an unknown method and a percentage over 100", async () => {
    await refused(
      send(owner, "PATCH", `/v1/terminals/${terminalId}`, { payRates: { payMethod: "weekly" } }),
      400,
      "validation",
    );
    await refused(
      send(owner, "PATCH", `/v1/terminals/${terminalId}`, { payRates: { revenuePercent: 100.5 } }),
      400,
      "validation",
    );
  });

  it("keeps paying by the mile when no method is set", async () => {
    const l = await newLoad();
    const trip = await tripFor(
      dan.id,
      stopsOf(l).map((s) => ({ loadStopId: s.id })),
      { loadedMiles: 100, deadheadMiles: 10 },
    );
    expect(payOf(trip)).toMatchObject({
      method: "per_mile",
      rates: { payMethod: { value: null, source: null } },
      loaded: { amount: 65 },
      deadhead: { amount: 4 },
      percent: { amount: 0 },
      hourly: { amount: 0 },
      flat: { amount: 0 },
      total: 69,
    });
  });

  it("takes a terminal's rates when its per-mile rate is not set", async () => {
    // A left-joined terminal whose first rate column was null used to come
    // back with none of its rates.
    const sparse = (
      await ok(
        send(owner, "POST", "/v1/terminals", {
          name: "Sparse",
          timezone: "America/Chicago",
          payRates: { payMethod: "flat", flatPerTrip: 300 },
        }),
        201,
      )
    ).id;
    n += 1;
    const driverId = (
      await ok(send(owner, "POST", "/v1/drivers", { name: `Pay ${n}`, terminalId: sparse }), 201)
    ).id;
    const l = await newLoad();
    let trip = await tripFor(
      driverId,
      stopsOf(l).map((s) => ({ loadStopId: s.id })),
    );
    expect(payOf(trip)).toMatchObject({
      method: "flat",
      rates: {
        payMethod: { value: "flat", source: "terminal" },
        flatPerTrip: { value: 300, source: "terminal" },
      },
      total: 300,
    });
    trip = await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
    expect(payOf(trip)).toMatchObject({ rates: { flatPerTrip: { value: 300, source: "terminal" } } });
  });

  it("pays a percent of the loads' revenue by line type, never lumper", async () => {
    const driverId = await newDriver({
      payMethod: "percent",
      revenuePercent: 75,
      fuelSurchargePercent: 100,
      accessorialPercent: 50,
      loadedRatePerMile: 1,
      extraStopFee: 100,
    });
    const l = await newLoad({
      rateItems: [
        { type: "linehaul", amount: 2000 },
        { type: "fuel_surcharge", amount: 300 },
        { type: "detention", amount: 100 },
        { type: "lumper", amount: 150 },
      ],
    });
    const trip = await tripFor(
      driverId,
      stopsOf(l).map((s) => ({ loadStopId: s.id })),
      { loadedMiles: 500 },
    );
    expect(payOf(trip)).toMatchObject({
      method: "percent",
      rates: { payMethod: { value: "percent", source: "driver" }, revenuePercent: { value: 75 } },
      loaded: { miles: 500, amount: 0 },
      percent: { loads: [{ loadId: l.id, source: "load", share: 1 }], amount: 1850 },
      total: 1850,
    });
    // The revenue behind it shows with rates:read, not in the pay view.
    expect(payOf(trip).percent).not.toHaveProperty("loads.0.revenue");
    expect(trip.loadRevenue).toEqual([
      {
        loadId: l.id,
        loadNumber: l.loadNumber,
        source: "load",
        share: 1,
        revenue: 2000,
        fuelSurcharge: 300,
        accessorial: 100,
      },
    ]);
    const seen = await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`));
    expect(seen).not.toHaveProperty("pay");
    expect(seen.loadRevenue).toHaveLength(1);
    // Revenue changes follow until settlement.
    await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, {
        rateItems: [{ type: "linehaul", amount: 1000 }],
      }),
    );
    const again = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    expect(payOf(again)).toMatchObject({ percent: { amount: 750 }, total: 750 });
    // A percentage not set for revenue the trip carries leaves the total open.
    const unset = await newDriver({ payMethod: "percent", revenuePercent: 80 });
    const l2 = await newLoad({
      rateItems: [
        { type: "linehaul", amount: 1000 },
        { type: "fuel_surcharge", amount: 100 },
      ],
    });
    const t2 = await tripFor(
      unset,
      stopsOf(l2).map((s) => ({ loadStopId: s.id })),
    );
    expect(payOf(t2)).toMatchObject({ percent: { amount: null }, total: null });
  });

  it("shares a load split over relay trips by loaded miles", async () => {
    const driverId = await newDriver({ payMethod: "percent", revenuePercent: 100 });
    const other = await newDriver({ payMethod: "percent", revenuePercent: 100 });
    const l = await newLoad({ rateItems: [{ type: "linehaul", amount: 2000 }] });
    const [pickup, delivery] = stopsOf(l);
    const first = await tripFor(
      driverId,
      [{ loadStopId: pickup?.id }, { kind: "relay", facilityId: atlanta }],
      {
        loadedMiles: 300,
      },
    );
    // Alone, the first leg has the whole load.
    expect(payOf(first)).toMatchObject({ percent: { amount: 2000 } });
    const second = await tripFor(
      other,
      [{ kind: "relay", facilityId: atlanta }, { loadStopId: delivery?.id }],
      {
        loadedMiles: 100,
      },
    );
    const leg1 = await ok(send(owner, "GET", `/v1/trips/${first.id}`));
    expect(payOf(leg1)).toMatchObject({ percent: { loads: [{ share: 0.75 }], amount: 1500 } });
    expect(leg1.loadRevenue).toMatchObject([{ share: 0.75, revenue: 1500 }]);
    expect(payOf(second)).toMatchObject({ percent: { loads: [{ share: 0.25 }], amount: 500 } });
    // A leg with no miles leaves the share open.
    await ok(send(owner, "PATCH", `/v1/trips/${second.id}`, { loadedMiles: null }));
    const open = await ok(send(owner, "GET", `/v1/trips/${first.id}`));
    expect(payOf(open)).toMatchObject({ percent: { loads: [{ share: null }], amount: null }, total: null });
  });

  it("reads an invoiced load's revenue from its invoice", async () => {
    const driverId = await newDriver({ payMethod: "percent", revenuePercent: 50 });
    const l = await newLoad({
      stops: [
        { type: "pickup", facilityId: fortWorth, appointmentStart: minutesAgo(300) },
        { type: "delivery", facilityId: fairburn, appointmentStart: minutesAgo(100) },
      ],
      rateItems: [{ type: "linehaul", amount: 1200 }],
    });
    let trip = await tripFor(
      driverId,
      stopsOf(l).map((s) => ({ loadStopId: s.id })),
    );
    trip = await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
    trip = await ok(
      stop(owner, trip, 0, { actualArrival: minutesAgo(300), actualDeparture: minutesAgo(250) }),
    );
    trip = await ok(
      stop(owner, trip, 1, { actualArrival: minutesAgo(100), actualDeparture: minutesAgo(50) }),
    );
    await ok(send(owner, "POST", "/v1/invoices", { loadId: l.id }), 201);
    trip = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    expect(payOf(trip)).toMatchObject({
      percent: { loads: [{ source: "invoice" }], amount: 600 },
    });
    expect(trip.loadRevenue).toMatchObject([{ source: "invoice", revenue: 1200 }]);
    // A charge added after billing counts once, unbilled or on its supplemental invoice.
    const [billed] = (await ok(send(owner, "GET", `/v1/loads/${l.id}`))).rateItems as Array<{ id: string }>;
    await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, {
        rateItems: [{ id: billed?.id }, { type: "linehaul", description: "Rate correction", amount: 200 }],
      }),
    );
    trip = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    expect(payOf(trip)).toMatchObject({ percent: { amount: 700 } });
    const original = (await ok(send(owner, "GET", `/v1/loads/${l.id}`))).invoice as { id: string };
    await ok(send(owner, "POST", "/v1/invoices", { supplementsId: original.id }), 201);
    trip = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    expect(payOf(trip)).toMatchObject({ percent: { amount: 700 } });
  });

  it("pays a TONU under percent pay from the load's TONU revenue only", async () => {
    const driverId = await newDriver({ payMethod: "percent", revenuePercent: 80, tonuPay: 999 });
    const l = await newLoad({
      stops: [
        { type: "pickup", facilityId: fortWorth, appointmentStart: minutesAgo(120) },
        { type: "delivery", facilityId: fairburn, appointmentStart: "2099-12-07T09:00" },
      ],
      rateItems: [
        { type: "linehaul", amount: 2000 },
        { type: "tonu", amount: 250 },
      ],
    });
    let trip = await tripFor(
      driverId,
      stopsOf(l).map((s) => ({ loadStopId: s.id })),
    );
    trip = await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
    trip = await ok(stop(owner, trip, 0, { actualArrival: minutesAgo(110) }));
    trip = await ok(send(owner, "PUT", `/v1/trips/${trip.id}/cancellation`, { reason: "tonu" }));
    expect(payOf(trip)).toMatchObject({
      tonu: { amount: 0 },
      percent: { loads: [{ share: 1 }], amount: 200 },
      total: 200,
    });
    expect(trip.loadRevenue).toMatchObject([{ share: 1, revenue: 250 }]);
    // The trip that then carries the load doesn't share the TONU line again.
    const next = await tripFor(
      await newDriver({ payMethod: "percent", revenuePercent: 50 }),
      stopsOf(l).map((s) => ({ loadStopId: s.id })),
    );
    expect(payOf(next)).toMatchObject({ percent: { amount: 1000 }, total: 1000 });
    expect(next.loadRevenue).toMatchObject([{ share: 1, revenue: 2000 }]);
  });

  it("pays no hours on a trip cancelled before any were worked", async () => {
    const driverId = await newDriver({ payMethod: "hourly", hourlyRate: 25 });
    const l = await newLoad();
    let trip = await tripFor(
      driverId,
      stopsOf(l).map((s) => ({ loadStopId: s.id })),
    );
    trip = await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
    trip = await ok(
      send(owner, "PUT", `/v1/trips/${trip.id}/cancellation`, { reason: "customer_cancelled" }),
    );
    expect(payOf(trip)).toMatchObject({ hourly: { hours: null, amount: 0 }, total: 0 });
  });

  it("pays by the hour from the trip's times, or the hours entered", async () => {
    const driverId = await newDriver({ payMethod: "hourly", hourlyRate: 25, detentionRatePerHour: 99 });
    const l = await newLoad({
      stops: [
        { type: "pickup", facilityId: fortWorth, appointmentStart: minutesAgo(300) },
        { type: "delivery", facilityId: fairburn, appointmentStart: "2099-12-07T09:00" },
      ],
    });
    let trip = await tripFor(
      driverId,
      stopsOf(l).map((s) => ({ loadStopId: s.id })),
      { loadedMiles: 100 },
    );
    expect(payOf(trip)).toMatchObject({
      hourly: { hours: null, hoursFrom: null, amount: null },
      total: null,
    });
    trip = await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
    trip = await ok(
      stop(owner, trip, 0, { actualArrival: minutesAgo(300), actualDeparture: minutesAgo(240) }),
    );
    trip = await ok(
      stop(owner, trip, 1, { actualArrival: minutesAgo(120), actualDeparture: minutesAgo(60) }),
    );
    expect(payOf(trip)).toMatchObject({
      method: "hourly",
      loaded: { amount: 0 },
      detention: { amount: 0 },
      hourly: { hours: 4, hoursFrom: "trip_times", amount: 100 },
      total: 100,
    });
    await refused(
      send(dispatcher, "PATCH", `/v1/trips/${trip.id}`, { paidHours: [{ driverId, hours: 5 }] }),
      403,
      "insufficient_scope",
    );
    await refused(
      send(owner, "PATCH", `/v1/trips/${trip.id}`, { paidHours: [{ driverId: eve.id, hours: 5 }] }),
      400,
      "validation",
    );
    trip = await ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, { paidHours: [{ driverId, hours: 5.5 }] }));
    expect(payOf(trip)).toMatchObject({ hourly: { hours: 5.5, hoursFrom: "entered", amount: 137.5 } });
    const [last] = await t.db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.entityId, trip.id), eq(events.type, "trip.updated")))
      .orderBy(desc(events.id))
      .limit(1);
    expect(last?.payload).toMatchObject({ changed: ["paidHours"] });
    trip = await ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, { paidHours: [{ driverId, hours: null }] }));
    expect(payOf(trip)).toMatchObject({ hourly: { hours: 4, hoursFrom: "trip_times" } });
  });

  it("drops the hours entered for a driver taken off the trip", async () => {
    const a = await newDriver({ payMethod: "hourly", hourlyRate: 20 });
    const b = await newDriver({ payMethod: "hourly", hourlyRate: 20 });
    const l = await newLoad();
    let trip = await tripFor(
      a,
      stopsOf(l).map((s) => ({ loadStopId: s.id })),
      { coDriverId: b },
    );
    trip = await ok(
      send(owner, "PATCH", `/v1/trips/${trip.id}`, {
        paidHours: [
          { driverId: a, hours: 3 },
          { driverId: b, hours: 2 },
        ],
      }),
    );
    // Hours for a co-driver being taken off in the same write are refused.
    await refused(
      send(owner, "PATCH", `/v1/trips/${trip.id}`, {
        coDriverId: null,
        paidHours: [{ driverId: b, hours: 4 }],
      }),
      400,
      "validation",
    );
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, { coDriverId: null }));
    trip = await ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, { coDriverId: b }));
    const pays = trip.pay as Array<Record<string, unknown>>;
    expect(pays.find((p) => p.driverId === a)).toMatchObject({ hourly: { hours: 3, hoursFrom: "entered" } });
    expect(pays.find((p) => p.driverId === b)).toMatchObject({ hourly: { hours: null, hoursFrom: null } });
  });

  it("pays a flat amount per trip plus extra stops and detention, none when cancelled", async () => {
    const driverId = await newDriver({
      payMethod: "flat",
      flatPerTrip: 400,
      loadedRatePerMile: 9,
      deadheadRatePerMile: 9,
      extraStopFee: 0,
      detentionRatePerHour: 0,
      freeDwellMinutes: 0,
    });
    const l = await newLoad();
    const trip = await tripFor(
      driverId,
      stopsOf(l).map((s) => ({ loadStopId: s.id })),
      { loadedMiles: 100, deadheadMiles: 50 },
    );
    expect(payOf(trip)).toMatchObject({
      method: "flat",
      loaded: { amount: 0 },
      deadhead: { amount: 0 },
      flat: { amount: 400 },
      total: 400,
    });
    // The trip's own method wins over the driver's.
    const perMile = await ok(
      send(owner, "PATCH", `/v1/trips/${trip.id}`, { payRates: { payMethod: "per_mile" } }),
    );
    expect(payOf(perMile)).toMatchObject({
      method: "per_mile",
      rates: { payMethod: { value: "per_mile", source: "trip" } },
      flat: { amount: 0 },
      total: 1350,
    });
  });
});
