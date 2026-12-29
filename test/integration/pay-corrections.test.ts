import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events, principal, tripDriverRates, trip as tripTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Pay corrections on closed trips, approval at the totals reviewed, and what
// escrow targets and minimums do (docs/design/pay-corrections.md).

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Pay = {
  driverId: string;
  total: number | null;
  rates: Record<string, { value: unknown; source: string | null }>;
  hourly: { hours: number | null; hoursFrom: string | null };
};
type Line = { kind: string; amount: number | null; itemKey: string; due: number | null };

let t: TestApp;
let owner: H;
let billing: H;
let dispatcher: H;
let driverH: H;
let customerId: string;
let pickup: string;
let delivery: string;
let terminalId: string;
let n = 0;

const day = (offset: number) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(
    new Date(Date.now() + offset * 86_400_000),
  );
const period = (k: number) => ({ periodStart: day(-7 + 10 * k), periodEnd: day(2 + 10 * k) });

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "pc-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "pc-billing", password: PASSWORD, roles: ["billing"] });
  await createUser(t, { username: "pc-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "pc-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "pc-owner")).headers;
  billing = (await accessTokenFor(t, "pc-billing")).headers;
  dispatcher = (await accessTokenFor(t, "pc-dispatcher")).headers;
  driverH = (await accessTokenFor(t, "pc-driver")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Broker" }), 201)).id;
  const place = async (name: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "Dallas", state: "TX" },
          lat: 33,
          lng: -97,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  pickup = await place("Shipper");
  delivery = await place("Receiver");
  // No per-mile rate: a trip's pay can't be worked out until one is set.
  terminalId = (
    await ok(
      send(owner, "POST", "/v1/terminals", {
        name: "Home",
        timezone: "America/Chicago",
        isDefault: true,
        payRates: {
          deadheadRatePerMile: 0,
          extraStopFee: 0,
          detentionRatePerHour: 0,
          freeDwellMinutes: 120,
          lateGraceMinutes: 60,
        },
      }),
      201,
    )
  ).id;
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

async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return r.status === 204 ? ({} as Rec) : ((await r.json()) as Rec);
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  const body = (await r.json()) as Rec & { type: string };
  expect(body.type).toBe(`${PROBLEM}${slug}`);
  return body;
}

async function newDriver(extra: Record<string, unknown> = {}) {
  n += 1;
  return ok(send(owner, "POST", "/v1/drivers", { name: `Driver ${n}`, terminalId, ...extra }), 201);
}

// A dispatched trip of one load for these drivers.
async function dispatched(driverIds: string[], extra: Record<string, unknown> = {}) {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `PC-${n}` }), 201);
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: pickup, appointmentStart: "2026-12-04T15:00" },
        { type: "delivery", facilityId: delivery, appointmentStart: "2026-12-05T09:00" },
      ],
      rateItems: [{ type: "linehaul", amount: 2000 }],
    }),
    201,
  );
  const trip = await ok(
    send(owner, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId: driverIds[0],
      ...(driverIds[1] ? { coDriverId: driverIds[1] } : {}),
      loadedMiles: 100,
      deadheadMiles: 0,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
      ...extra,
    }),
    201,
  );
  return ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
}

async function completed(driverIds: string[], extra: Record<string, unknown> = {}) {
  const trip = await dispatched(driverIds, extra);
  for (const s of trip.stops as Rec[]) {
    const at = new Date().toISOString();
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, { actualArrival: at }));
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, { actualDeparture: at }));
  }
  return ok(send(owner, "PUT", `/v1/trips/${trip.id}/completion`));
}

const fix = (trip: Rec, body: unknown, h = owner, extra: H = {}) =>
  send(h, "PATCH", `/v1/trips/${trip.id}/pay`, body, extra);
const payOf = (trip: Rec, driverId?: string) => {
  const all = trip.pay as Pay[];
  return (driverId ? all.find((p) => p.driverId === driverId) : all[0]) as Pay;
};
const draftFor = (driverId: string, k = 0) =>
  ok(send(billing, "POST", "/v1/settlements", { driverId, ...period(k) }), 201);
const linesOf = (s: Rec) => (s.lines as Line[]).map((l) => [l.kind, l.amount]);
const lastEvent = async (id: string) =>
  (
    await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, id), eq(events.type, "trip.updated")))
      .orderBy(desc(events.id))
      .limit(1)
  )[0]?.payload as { changed: string[]; before: Record<string, unknown>; after: Record<string, unknown> };

describe("correcting a closed trip's pay", () => {
  it("fills in a missing rate without reopening the trip", async () => {
    const d = await newDriver();
    const trip = await completed([d.id]);
    expect(payOf(trip).total).toBeNull();
    const draft = await draftFor(d.id);
    await refused(send(billing, "POST", `/v1/settlements/${draft.id}/approve`), 409, "pay-incomplete");
    const said = await refused(
      send(owner, "PATCH", `/v1/trips/${trip.id}`, { payRates: { loadedRatePerMile: 0.5 } }),
      409,
      "trip-state",
    );
    expect(said.detail).toContain("/pay");

    const body = { payRates: { loadedRatePerMile: 0.5 }, was: { payRates: { loadedRatePerMile: null } } };
    const after = await ok(fix(trip, body));
    expect(after).toMatchObject({ status: "completed", completion: trip.completion });
    expect(payOf(after)).toMatchObject({
      total: 50,
      rates: { loadedRatePerMile: { value: 0.5, source: "trip" } },
    });
    const event = await lastEvent(trip.id);
    expect(event.changed).toEqual(["payRates"]);
    expect(event.before).toMatchObject({ payRates: { loadedRatePerMile: null } });
    expect(event.after).toMatchObject({ payRates: { loadedRatePerMile: 0.5 } });
    // Sent again after a lost answer: nothing more is written.
    const again = await ok(fix(trip, body));
    expect(again.updatedAt).toBe(after.updatedAt);
    expect(linesOf(await ok(send(billing, "GET", `/v1/settlements/${draft.id}`)))).toEqual([
      ["trip_pay", 50],
    ]);
  });

  it("writes nothing when a value changed since it was read", async () => {
    const d = await newDriver();
    const trip = await completed([d.id]);
    await ok(fix(trip, { loadedMiles: 120, was: { loadedMiles: 100 } }));
    const said = await refused(
      fix(trip, {
        loadedMiles: 130,
        payRates: { loadedRatePerMile: 0.6 },
        was: { loadedMiles: 100, payRates: { loadedRatePerMile: null } },
      }),
      409,
      "trip-pay-changed",
    );
    expect(said.fields).toEqual(["loadedMiles"]);
    const now = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    expect(now).toMatchObject({ loadedMiles: 120, payRates: { loadedRatePerMile: null } });
    // A value nobody named may have changed: it isn't this correction's business.
    await ok(fix(trip, { deadheadMiles: 5, was: { deadheadMiles: 0, loadedMiles: 100 } }));
  });

  it("asks for each value as read, and for something to change", async () => {
    const d = await newDriver();
    const other = await newDriver();
    const trip = await completed([d.id]);
    const said = await refused(
      fix(trip, { loadedMiles: 5, payRates: { hourlyRate: 20 }, was: { payRates: { flatPerTrip: null } } }),
      400,
      "validation",
    );
    expect(said.detail).toContain("loadedMiles, payRates.hourlyRate");
    await refused(fix(trip, { loadedMiles: 5 }), 400, "validation");
    await refused(fix(trip, { was: {} }), 400, "validation");
    await refused(fix(trip, { notes: "x", was: {} }), 400, "validation");
    const hours = (driverId: string, h: number | null) => [{ driverId, hours: h }];
    await refused(
      fix(trip, { paidHours: hours(other.id, 5), was: { paidHours: hours(other.id, null) } }),
      400,
      "validation",
    );
    const twice = [...hours(d.id, 5), ...hours(d.id, 6)];
    await refused(fix(trip, { paidHours: twice, was: { paidHours: hours(d.id, null) } }), 400, "validation");
  });

  it("is for closed trips, and a cancelled one stays cancelled", async () => {
    const d = await newDriver();
    const trip = await dispatched([d.id], { deadheadMiles: null });
    await refused(fix(trip, { deadheadMiles: 40, was: { deadheadMiles: null } }), 409, "trip-state");
    const cancelled = await ok(
      send(owner, "PUT", `/v1/trips/${trip.id}/cancellation`, { reason: "customer_cancelled" }),
    );
    expect(payOf(cancelled).total).toBeNull();
    const after = await ok(
      fix(trip, {
        deadheadMiles: 40,
        payRates: { deadheadRatePerMile: 0.5 },
        was: { deadheadMiles: null, payRates: { deadheadRatePerMile: null } },
      }),
    );
    expect(after).toMatchObject({ status: "cancelled", cancellation: cancelled.cancellation });
    expect(payOf(after).total).toBe(20);
  });

  it("needs pay:write, and answers only what the caller may read", async () => {
    const [mine] = await t.db.select().from(principal).where(eq(principal.username, "pc-driver"));
    const d = await newDriver({ principalId: mine?.id });
    const trip = await completed([d.id]);
    const body = { loadedMiles: 90, was: { loadedMiles: 100 } };
    for (const h of [billing, dispatcher, driverH])
      await refused(fix(trip, body, h), 403, "insufficient_scope");
    await refused(fix({ id: "0190a1b2-0000-7000-8000-000000000000" }, body), 404, "not-found");
    await ok(fix(trip, body, owner, { "idempotency-key": "pc-1" }));
    await ok(fix(trip, body, owner, { "idempotency-key": "pc-1" }));
    // The driver sees the trip, not its pay.
    const seen = await ok(send(driverH, "GET", `/v1/trips/${trip.id}`));
    expect(seen.loadedMiles).toBe(90);
    expect(seen).not.toHaveProperty("driverRates");
  });

  it("sets one driver's rate on a team trip and leaves the other's", async () => {
    const a = await newDriver({ payRates: { loadedRatePerMile: 0.4 } });
    const b = await newDriver();
    const trip = await completed([a.id, b.id]);
    expect(trip.driverRates).toMatchObject([
      { driverId: a.id, payRates: { loadedRatePerMile: null } },
      { driverId: b.id, payRates: { loadedRatePerMile: null } },
    ]);
    const rate = (driverId: string, v: number | null) => [{ driverId, payRates: { loadedRatePerMile: v } }];
    let after = await ok(fix(trip, { driverRates: rate(b.id, 0.3), was: { driverRates: rate(b.id, null) } }));
    expect(payOf(after, a.id).total).toBe(40);
    expect(payOf(after, b.id)).toMatchObject({
      total: 30,
      rates: { loadedRatePerMile: { value: 0.3, source: "trip_driver" } },
    });
    // It wins over a rate set for the whole trip.
    after = await ok(
      fix(trip, { payRates: { loadedRatePerMile: 0.5 }, was: { payRates: { loadedRatePerMile: null } } }),
    );
    expect([payOf(after, a.id).total, payOf(after, b.id).total]).toEqual([50, 30]);
    // Cleared: back to the trip's, and no empty row is kept.
    after = await ok(fix(trip, { driverRates: rate(b.id, null), was: { driverRates: rate(b.id, 0.3) } }));
    expect(payOf(after, b.id).total).toBe(50);
    expect(await t.db.select().from(tripDriverRates).where(eq(tripDriverRates.tripId, trip.id))).toEqual([]);
  });

  it("holds what an approved statement counts, driver by driver", async () => {
    const a = await newDriver({ payRates: { loadedRatePerMile: 0.4 } });
    const b = await newDriver({ payRates: { payMethod: "hourly", hourlyRate: 20 } });
    const trip = await completed([a.id, b.id]);
    const sa = await draftFor(a.id);
    await ok(send(billing, "POST", `/v1/settlements/${sa.id}/approve`));
    const miles = { loadedMiles: 90, was: { loadedMiles: 100 } };
    await refused(fix(trip, miles), 409, "settled");
    const hours = (driverId: string, h: number | null) => [{ driverId, hours: h }];
    await refused(
      fix(trip, { paidHours: hours(a.id, 5), was: { paidHours: hours(a.id, null) } }),
      409,
      "settled",
    );
    // One settled part refuses the whole correction.
    await refused(
      fix(trip, {
        paidHours: [...hours(b.id, 8), ...hours(a.id, 5)],
        was: { paidHours: [...hours(a.id, null), ...hours(b.id, null)] },
      }),
      409,
      "settled",
    );
    // The co-driver's is still open.
    const after = await ok(
      fix(trip, { paidHours: hours(b.id, 8.25), was: { paidHours: hours(b.id, null) } }),
    );
    expect(payOf(after, b.id)).toMatchObject({ total: 165, hourly: { hours: 8.25, hoursFrom: "entered" } });
    // As it is already: nothing to refuse.
    await ok(fix(trip, { loadedMiles: 100, was: { loadedMiles: 100 } }));
    await ok(send(billing, "POST", `/v1/settlements/${sa.id}/reopen`));
    await ok(fix(trip, miles));
  });

  it("holds a relay leg's miles while the other leg's share is settled", async () => {
    const percent = { payRates: { payMethod: "percent", revenuePercent: 50 } };
    const [a, b] = [await newDriver(percent), await newDriver(percent)];
    const load = await ok(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: [
          { type: "pickup", facilityId: pickup, appointmentStart: "2026-12-04T15:00" },
          { type: "delivery", facilityId: delivery, appointmentStart: "2026-12-05T09:00" },
        ],
        rateItems: [{ type: "linehaul", amount: 1000 }],
      }),
      201,
    );
    const [first, last] = (load.stops as Rec[]).map((s) => ({ loadStopId: s.id }));
    const relay = { kind: "relay", facilityId: delivery };
    // Both legs exist before either pays, so each is half the load.
    const legs: Rec[] = [];
    for (const [who, stops] of [
      [a, [first, relay]],
      [b, [relay, last]],
    ] as const) {
      n += 1;
      const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `PC-${n}` }), 201);
      const body = { truckId: truck.id, driverId: who.id, loadedMiles: 100, deadheadMiles: 0, stops };
      legs.push(await ok(send(owner, "POST", "/v1/trips", body), 201));
    }
    for (const leg of legs) {
      await ok(send(owner, "PUT", `/v1/trips/${leg.id}/dispatch`));
      for (const s of leg.stops as Rec[]) {
        const at = new Date().toISOString();
        await ok(send(owner, "PATCH", `/v1/trips/${leg.id}/stops/${s.id}`, { actualArrival: at }));
        await ok(send(owner, "PATCH", `/v1/trips/${leg.id}/stops/${s.id}`, { actualDeparture: at }));
      }
      await ok(send(owner, "PUT", `/v1/trips/${leg.id}/completion`));
    }
    const s = await draftFor(b.id);
    expect(linesOf(s)).toEqual([["trip_pay", 250]]);
    await ok(send(billing, "POST", `/v1/settlements/${s.id}/approve`));
    const miles = { loadedMiles: 300, was: { loadedMiles: 100 } };
    await refused(fix(legs[0] as Rec, miles), 409, "settled");
    await ok(fix(legs[0] as Rec, { deadheadMiles: 5, was: { deadheadMiles: 0 } }));
    // Nobody is asked for loaded miles that would be refused.
    const asked = async () => {
      const { items } = await ok<{ items: Rec[] }>(
        send(owner, "GET", "/v1/attention?kind=trip_miles_missing&limit=100"),
      );
      return items.find((i) => (i.subject as Rec).id === legs[0]?.id)?.facts;
    };
    const lacking = (miles: { loadedMiles: string | null; deadheadMiles: string | null }) =>
      t.db
        .update(tripTable)
        .set({ ...miles, deliveredAt: new Date(Date.now() - 2 * 3_600_000) })
        .where(eq(tripTable.id, legs[0]?.id as string));
    await lacking({ loadedMiles: null, deadheadMiles: "5" });
    expect(await asked()).toBeUndefined();
    await lacking({ loadedMiles: null, deadheadMiles: null });
    expect(await asked()).toMatchObject({ missingMiles: ["deadhead"] });
    await lacking({ loadedMiles: "100", deadheadMiles: "5" });
    await ok(send(billing, "POST", `/v1/settlements/${s.id}/reopen`));
    expect(payOf(await ok(fix(legs[0] as Rec, miles))).total).toBe(375);
  });

  it("takes a driver's own rates on an open trip too, and drops them with the driver", async () => {
    const a = await newDriver({ payRates: { loadedRatePerMile: 0.4 } });
    const b = await newDriver({ payRates: { loadedRatePerMile: 0.4 } });
    const trip = await dispatched([a.id, b.id]);
    const own = { driverRates: [{ driverId: b.id, payRates: { loadedRatePerMile: 0.25 } }] };
    await refused(send(dispatcher, "PATCH", `/v1/trips/${trip.id}`, own), 403, "insufficient_scope");
    const set = await ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, own));
    expect(payOf(set, b.id).total).toBe(25);
    expect((await lastEvent(trip.id)).changed).toEqual(["driverRates"]);
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, { coDriverId: null }));
    expect((await lastEvent(trip.id)).changed).toEqual(["coDriverId", "driverRates"]);
    const back = await ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, { coDriverId: b.id }));
    expect(payOf(back, b.id).total).toBe(40);
  });
});

describe("approving at the totals reviewed", () => {
  it("refuses once the draft comes to something else", async () => {
    const d = await newDriver({ payRates: { loadedRatePerMile: 0.5 } });
    const trip = await completed([d.id]);
    const s = await draftFor(d.id);
    expect(s).toMatchObject({ netPay: 50, carriedOut: 0 });
    await ok(fix(trip, { loadedMiles: 200, was: { loadedMiles: 100 } }));
    const approve = (body?: unknown) => send(billing, "POST", `/v1/settlements/${s.id}/approve`, body);
    const said = await refused(approve({ netPay: 50 }), 409, "settlement-changed");
    expect(said).toMatchObject({ earnings: 100, deductions: 0, netPay: 100, carriedOut: 0 });
    await refused(approve({ netPay: 100, carriedOut: 5 }), 409, "settlement-changed");
    await refused(approve({ net: 100 }), 400, "validation");
    expect((await ok(send(billing, "GET", `/v1/settlements/${s.id}`))).status).toBe("draft");
    expect(await ok(approve({ netPay: 100, carriedOut: 0 }))).toMatchObject({
      status: "approved",
      netPay: 100,
    });
  });

  it("sees more pay taken up by a loan", async () => {
    const d = await newDriver({ payRates: { loadedRatePerMile: 5 } });
    const trip = await completed([d.id]);
    await ok(
      send(billing, "POST", "/v1/pay-deductions", {
        driverId: d.id,
        kind: "loan",
        amount: 1000,
        startsOn: day(-30),
      }),
      201,
    );
    const { id, earnings, deductions, netPay, carriedOut } = await draftFor(d.id);
    expect({ earnings, deductions, netPay, carriedOut }).toEqual({
      earnings: 500,
      deductions: 500,
      netPay: 0,
      carriedOut: 0,
    });
    await ok(fix(trip, { loadedMiles: 180, was: { loadedMiles: 100 } }));
    await refused(
      send(billing, "POST", `/v1/settlements/${id}/approve`, { earnings, deductions, netPay, carriedOut }),
      409,
      "settlement-changed",
    );
  });

  it("sees a larger shortfall behind the same net pay of 0", async () => {
    const d = await newDriver();
    const advance = (amount: number) =>
      ok(
        send(billing, "POST", "/v1/pay-adjustments", {
          driverId: d.id,
          kind: "advance",
          amount,
          note: "Cash",
        }),
        201,
      );
    await advance(50);
    const s = await draftFor(d.id);
    expect(s).toMatchObject({ netPay: 0, carriedOut: 50 });
    await advance(25);
    const approve = (body: unknown) => send(billing, "POST", `/v1/settlements/${s.id}/approve`, body);
    await refused(approve({ netPay: 0, carriedOut: 50 }), 409, "settlement-changed");
    await ok(approve({ netPay: 0, carriedOut: 75 }));
    await refused(
      send(billing, "PATCH", `/v1/settlements/${s.id}`, { driverNotes: "Late" }),
      409,
      "settlement-state",
    );
    await ok(send(billing, "PATCH", `/v1/settlements/${s.id}`, { internalNotes: "Late" }));
  });
});

describe("escrow target and minimum", () => {
  const account = async (driverId: string, extra: Record<string, unknown>, status = 201): Promise<Rec> => {
    const r = await send(billing, "POST", "/v1/escrow-accounts", { driverId, name: "Escrow", ...extra });
    return status === 201 ? ok(r, 201) : refused(r, status, "validation");
  };
  const opening = (id: string, amount: number) =>
    ok(
      send(billing, "POST", `/v1/escrow-accounts/${id}/entries`, {
        kind: "opening",
        amount,
        occurredOn: day(-20),
      }),
      201,
    );
  const deposit = (driverId: string, escrowAccountId: string, amount: number) =>
    ok(
      send(billing, "POST", "/v1/pay-deductions", {
        driverId,
        kind: "escrow_deposit",
        amount,
        startsOn: day(-30),
        escrowAccountId,
      }),
      201,
    );
  const withdrawal = (driverId: string, escrowAccountId: string, amount: number) =>
    ok(
      send(billing, "POST", "/v1/pay-adjustments", {
        driverId,
        kind: "escrow_withdrawal",
        amount,
        note: "Tires",
        escrowAccountId,
      }),
      201,
    );
  const approve = (s: Rec) => send(billing, "POST", `/v1/settlements/${s.id}/approve`);

  it("stops deposits at the target and starts again after a withdrawal", async () => {
    const d = await newDriver({ payRates: { loadedRatePerMile: 5 } });
    await completed([d.id]); // $500
    const a = await account(d.id, { targetAmount: 250 });
    await opening(a.id, 130);
    const first = await deposit(d.id, a.id, 100);
    await deposit(d.id, a.id, 100);
    let s = await draftFor(d.id);
    expect(linesOf(s)).toEqual([
      ["trip_pay", 500],
      ["deduction", -100],
      ["deduction", -20],
    ]);
    // One held over leaves its room to the other.
    const hold = (held: boolean) =>
      ok(send(billing, "POST", `/v1/settlements/${s.id}/holds`, { itemKey: `deduction:${first.id}`, held }));
    expect(linesOf(await hold(true))).toEqual([
      ["trip_pay", 500],
      ["deduction", -100],
    ]);
    await hold(false);
    await ok(approve(s));
    const balance = async () => (await ok(send(billing, "GET", `/v1/escrow-accounts/${a.id}`))).balance;
    expect(await balance()).toBe(250);

    s = await draftFor(d.id, 1);
    expect(linesOf(s)).toEqual([]);
    // Money paid out makes room, but isn't taken straight back.
    await ok(
      send(billing, "POST", "/v1/pay-adjustments", {
        driverId: d.id,
        kind: "escrow_withdrawal",
        amount: 60,
        note: "Tires",
        escrowAccountId: a.id,
        settlementId: s.id,
      }),
      201,
    );
    s = await ok(send(billing, "GET", `/v1/settlements/${s.id}`));
    expect(linesOf(s)).toEqual([["adjustment", 60]]);
    await ok(approve(s));
    expect(await balance()).toBe(190);
    expect(linesOf(await draftFor(d.id, 2))).toEqual([]);
  });

  it("refuses a withdrawal below the minimum until the driver has left", async () => {
    const d = await newDriver({ classification: "lease_purchase" });
    const a = await account(d.id, { minimumAmount: 100 });
    await opening(a.id, 150);
    await withdrawal(d.id, a.id, 80);
    const s = await draftFor(d.id);
    const said = await refused(approve(s), 409, "escrow-minimum");
    expect(said).toMatchObject({ escrowAccountId: a.id, minimumAmount: 100, balance: 70 });
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { terminatedOn: day(3) }));
    await refused(approve(s), 409, "escrow-minimum");
    // On the last statement the fund goes back, and no more is put in.
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { terminatedOn: day(0) }));
    await deposit(d.id, a.id, 25);
    expect(linesOf(await ok(send(billing, "GET", `/v1/settlements/${s.id}`)))).toEqual([["adjustment", 80]]);
    await ok(approve(s));
  });

  it("lets the office clear the minimum, and never blocks a deposit", async () => {
    const d = await newDriver({ payRates: { loadedRatePerMile: 1 } });
    await completed([d.id]);
    const a = await account(d.id, { minimumAmount: 500, targetAmount: 1000 });
    await deposit(d.id, a.id, 50);
    await ok(approve(await draftFor(d.id)));
    await withdrawal(d.id, a.id, 10);
    const s = await draftFor(d.id, 1);
    await refused(approve(s), 409, "escrow-minimum");
    await ok(send(billing, "PATCH", `/v1/escrow-accounts/${a.id}`, { minimumAmount: null }));
    await ok(approve(s));
  });

  it("refuses a minimum above the target", async () => {
    const d = await newDriver();
    await account(d.id, { minimumAmount: 300, targetAmount: 200 }, 400);
    const a = await account(d.id, { minimumAmount: 100, targetAmount: 200 });
    await refused(
      send(billing, "PATCH", `/v1/escrow-accounts/${a.id}`, { targetAmount: 50 }),
      400,
      "validation",
    );
    await ok(send(billing, "PATCH", `/v1/escrow-accounts/${a.id}`, { targetAmount: 100 }));
  });
});
