import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { principal, tripStop, trip as tripTable } from "../../src/db/schema/index.js";
import { midnight } from "../../src/fleet/days.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Minimum pay (docs/design/minimum-pay.md): its terms, what a statement makes
// up, what a trip paid later gives back, and what approval asks.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const ZONE = "America/Chicago";
const HOUR = 3_600_000;
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Line = { kind: string; amount: number; description: string; detail: Rec };

let t: TestApp;
let owner: H;
let dispatcher: H;
let driverH: H;
let driverPrincipal: string;
let customerId: string;
let terminalId: string;
let yard: string;
let n = 0;

const day = (offset: number) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: ZONE }).format(new Date(Date.now() + offset * 24 * HOUR));
const at = (offset: number, hour: number) => new Date(midnight(day(offset), ZONE) + hour * HOUR);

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
  const out = (await r.json()) as Rec;
  expect(out.type).toBe(`${PROBLEM}${slug}`);
  return out;
}

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "mp-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "mp-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "mp-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "mp-owner")).headers;
  dispatcher = (await accessTokenFor(t, "mp-dispatcher")).headers;
  driverH = (await accessTokenFor(t, "mp-driver")).headers;
  const [who] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, "mp-driver"));
  driverPrincipal = who?.id as string;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Broker" }), 201)).id;
  yard = (
    await ok(
      send(owner, "POST", "/v1/facilities", {
        name: "Yard",
        address: { line1: "1 Main St", city: "Dallas", state: "TX" },
        lat: 32.78,
        lng: -96.8,
        timezone: ZONE,
      }),
      201,
    )
  ).id;
  terminalId = (
    await ok(
      send(owner, "POST", "/v1/terminals", {
        name: "Home",
        timezone: ZONE,
        isDefault: true,
        facilityId: yard,
        paySchedule: { frequency: "weekly", anchor: day(-28), payDayOffsetDays: 5 },
        payRates: {
          loadedRatePerMile: 0.5,
          deadheadRatePerMile: 0.5,
          extraStopFee: 25,
          detentionRatePerHour: 20,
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

const newDriver = (extra: Record<string, unknown> = {}) =>
  ok(send(owner, "POST", "/v1/drivers", { name: `Driver ${++n}`, terminalId, ...extra }), 201);
const terms = (driverId: string, body: Record<string, unknown>) =>
  ok(send(owner, "PUT", `/v1/drivers/${driverId}/minimum-pay`, { startsOn: day(-30), ...body }));

// A completed trip whose first stop was on one day and whose last on another.
async function trip(
  driverId: string,
  out: number,
  back: number,
  miles: number,
  extra: Record<string, unknown> = {},
) {
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `MP-${++n}` }), 201);
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: yard, appointmentStart: "2026-12-04T15:00" },
        { type: "delivery", facilityId: yard, appointmentStart: "2026-12-05T09:00" },
      ],
      rateItems: [{ type: "linehaul", amount: 2000 }],
    }),
    201,
  );
  const made = await ok(
    send(owner, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId,
      loadedMiles: miles,
      deadheadMiles: 0,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
      ...extra,
    }),
    201,
  );
  await ok(send(owner, "PUT", `/v1/trips/${made.id}/dispatch`));
  for (const s of made.stops as Rec[]) {
    const now = new Date().toISOString();
    await ok(send(owner, "PATCH", `/v1/trips/${made.id}/stops/${s.id}`, { actualArrival: now }));
    await ok(send(owner, "PATCH", `/v1/trips/${made.id}/stops/${s.id}`, { actualDeparture: now }));
  }
  await ok(send(owner, "PUT", `/v1/trips/${made.id}/completion`));
  const [from, to] = [at(out, 6), at(back, 14)];
  await t.db
    .update(tripTable)
    .set({
      createdAt: from,
      crewSince: from,
      dispatchedAt: from,
      startedAt: from,
      deliveredAt: to,
      completedAt: to,
    })
    .where(eq(tripTable.id, made.id));
  for (const [i, s] of (made.stops as Rec[]).entries())
    await t.db
      .update(tripStop)
      .set(i ? { actualArrival: to, actualDeparture: to } : { actualArrival: from, actualDeparture: from })
      .where(eq(tripStop.id, s.id));
  return made;
}

// A statement for seven days ending so many days from today.
const draftFor = (driverId: string, end = -1, days = 7) =>
  ok(
    send(owner, "POST", "/v1/settlements", {
      driverId,
      periodStart: day(end - days + 1),
      periodEnd: day(end),
    }),
    201,
  );
const again = (id: string) => ok(send(owner, "GET", `/v1/settlements/${id}`));
const missed = (id: string, minimumPayDaysMissed: number | null) =>
  ok(send(owner, "PATCH", `/v1/settlements/${id}`, { minimumPayDaysMissed }));
const approve = (id: string) => send(owner, "POST", `/v1/settlements/${id}/approve`);
const hold = (id: string, tripId: string, driverId: string) =>
  ok(
    send(owner, "POST", `/v1/settlements/${id}/holds`, { itemKey: `trip:${tripId}:${driverId}`, held: true }),
  );
const amounts = (s: Rec) => (s.lines as Line[]).map((l) => [l.kind, l.amount]);

describe("the terms", () => {
  it("start with none, and are read and set by those who keep pay rates", async () => {
    expect(await ok(send(owner, "GET", "/v1/settings/minimum-pay"))).toEqual({ own: null, effective: null });
    const body = { basis: "pay", amount: 1000 };
    await refused(send(dispatcher, "PUT", "/v1/settings/minimum-pay", body), 403, "insufficient_scope");
    await refused(send(driverH, "GET", "/v1/settings/minimum-pay"), 403, "insufficient_scope");
    for (const bad of [
      { basis: "pay" },
      { basis: "miles", amount: 1000 },
      { basis: "pay", amount: 10.001 },
      { basis: "pay", amount: 1000, daysPerWeek: 8 },
      { basis: "pay", amount: 1000, startsOn: day(-60) },
    ])
      await refused(send(owner, "PUT", "/v1/settings/minimum-pay", bad), 400, "validation");
  });

  it("count whole, a driver's own first, and the company's only for company drivers", async () => {
    const d = await newDriver();
    const contractor = await newDriver({ classification: "owner_operator" });
    expect(
      await ok(send(owner, "PUT", "/v1/settings/minimum-pay", { basis: "pay", amount: 1000 })),
    ).toMatchObject({
      own: { amount: 1000, per: "week", daysPerWeek: 5, countsBonuses: false, startsOn: day(0) },
      effective: { from: "company" },
    });
    const of = (id: string) => ok(send(owner, "GET", `/v1/drivers/${id}/minimum-pay`));
    expect(await of(d.id)).toMatchObject({
      own: null,
      effective: { from: "company", amount: 1000 },
    });
    expect(await of(contractor.id)).toEqual({ own: null, effective: null });
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/minimum-pay`, { basis: "none" }));
    expect(await of(d.id)).toMatchObject({ effective: { from: "own", basis: "none" } });
    await ok(send(owner, "DELETE", `/v1/drivers/${d.id}/minimum-pay`));
    expect(await of(d.id)).toMatchObject({ effective: { from: "company", amount: 1000 } });
    expect(await ok(send(owner, "DELETE", "/v1/settings/minimum-pay"))).toEqual({
      own: null,
      effective: null,
    });
    await refused(send(owner, "GET", "/v1/drivers/nope/minimum-pay"), 404, "not-found");
    const events = await ok(send(owner, "GET", "/v1/events?limit=200"));
    expect(
      (events.items as Array<{ type: string }>).some((e) => e.type === "minimum_pay_terms.updated"),
    ).toBe(true);
  });
});

describe("a statement", () => {
  it("makes a short week up, and leaves a full one alone", async () => {
    const d = await newDriver({ principalId: driverPrincipal });
    await terms(d.id, { basis: "pay", amount: 1000 });
    await trip(d.id, -6, -2, 1500);
    const s = await draftFor(d.id);
    expect(amounts(s)).toEqual([
      ["trip_pay", 750],
      ["minimum_pay", 250],
    ]);
    expect(s).toMatchObject({
      earnings: 1000,
      minimumPay: { minimum: 1000, counted: 750, topUp: 250, needsReview: false },
    });
    await trip(d.id, -1, -1, 800);
    const full = await again(s.id);
    expect(full).toMatchObject({ earnings: 1150, minimumPay: { counted: 1150, topUp: 0 } });
    expect(amounts(full).some(([k]) => k === "minimum_pay")).toBe(false);
    await ok(approve(s.id));
  });

  it("asks how many days were missed before it makes up for days without a trip", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000 });
    await trip(d.id, -6, -5, 400);
    const s = await draftFor(d.id);
    expect(s.minimumPay).toMatchObject({ needsReview: true, topUp: 800, daysToWork: 5 });
    expect((s.minimumPay as Rec).daysWithoutTrip).toHaveLength(5);
    await refused(approve(s.id), 409, "minimum-pay-review");
    // Two of five days: 600, less 200 earned.
    expect(await missed(s.id, 2)).toMatchObject({
      minimumPayDaysMissed: 2,
      minimumPay: { minimum: 600, topUp: 400, needsReview: false },
    });
    // Other dates: asked anew.
    expect(await ok(send(owner, "PATCH", `/v1/settlements/${s.id}`, { periodStart: day(-8) }))).toMatchObject(
      { minimumPayDaysMissed: null },
    );
    await ok(send(owner, "PATCH", `/v1/settlements/${s.id}`, { periodStart: day(-7) }));
    await missed(s.id, 0);
    const done = await ok(approve(s.id));
    expect(amounts(done)).toEqual([
      ["trip_pay", 200],
      ["minimum_pay", 800],
    ]);
    await refused(
      send(owner, "PATCH", `/v1/settlements/${s.id}`, { minimumPayDaysMissed: 1 }),
      409,
      "settlement-state",
    );
    const pdf = await send(owner, "GET", `/v1/settlements/${s.id}/pdf`);
    expect(pdf.status).toBe(200);
  });

  it("pays missing miles at the driver's rate, or the terms' own", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "miles", miles: 2500 });
    await trip(d.id, -6, -2, 2000, { deadheadMiles: 100 });
    const s = await draftFor(d.id);
    expect(amounts(s)).toEqual([
      ["trip_pay", 1050],
      ["minimum_pay", 200],
    ]);
    expect((s.lines as Line[]).map((l) => l.description.replace(/TR-[\d-]+/, "TR-1"))).toEqual([
      "Trip TR-1, Mileage (100 Empty, 2,000 Loaded)",
      "Minimum pay top-up",
    ]);
    await terms(d.id, { basis: "miles", miles: 2500, ratePerMile: 0.6, countsEmptyMiles: false });
    expect(await again(s.id)).toMatchObject({
      minimumPay: { counted: 2000, short: 500, ratePerMile: 0.6, topUp: 300 },
    });
  });

  it("waits for a rate when miles are short and none is set", async () => {
    const bare = await ok(send(owner, "POST", "/v1/terminals", { name: "Bare", timezone: ZONE }), 201);
    const d = await newDriver({
      terminalId: bare.id,
      payRates: { payMethod: "flat", flatPerTrip: 300, extraStopFee: 0, detentionRatePerHour: 0 },
    });
    await ok(
      send(owner, "PATCH", `/v1/drivers/${d.id}`, {
        payRates: { freeDwellMinutes: 120, lateGraceMinutes: 60 },
      }),
    );
    await terms(d.id, { basis: "miles", miles: 2000 });
    await trip(d.id, -6, -2, 900);
    const s = await draftFor(d.id);
    expect(s.minimumPay).toMatchObject({ rateMissing: true, short: 1100, topUp: 0 });
    await refused(approve(s.id), 409, "minimum-pay-review");
  });

  it("counts bonuses and other pay as the terms say", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000 });
    await trip(d.id, -6, -2, 1000);
    const add = (kind: string, amount: number) =>
      ok(
        send(owner, "POST", "/v1/pay-adjustments", {
          driverId: d.id,
          kind,
          amount,
          note: "x",
          occurredOn: day(-3),
        }),
        201,
      );
    await add("bonus", 100);
    await add("other_earning", 150);
    const s = await draftFor(d.id);
    expect(s).toMatchObject({ minimumPay: { counted: 650, topUp: 350 }, earnings: 1100 });
    await terms(d.id, { basis: "pay", amount: 1000, countsBonuses: true, countsOtherPay: false });
    expect(await again(s.id)).toMatchObject({
      minimumPay: { counted: 600, topUp: 400 },
      earnings: 1150,
    });
  });

  it("starts with the first period that begins on the day given", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000, startsOn: day(-3) });
    await trip(d.id, -6, -2, 1000);
    const s = await draftFor(d.id);
    expect(s.minimumPay).toBeNull();
    expect(amounts(s)).toEqual([["trip_pay", 500]]);
  });

  it("is drafted by a pay run for a driver with no trip at all", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000 });
    const run = await ok(send(owner, "POST", "/v1/settlements/run", {}), 200);
    const mine = (run.created as Rec[]).find((s) => s.driverId === d.id);
    expect(mine).toMatchObject({ earnings: 1000, minimumPay: { needsReview: true } });
  });
});

describe("a trip paid on a later statement", () => {
  it("gives back what was made up for its days, so every dollar counts once", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000 });
    // Eight days, four in each week, for 2,400.
    await trip(d.id, -11, -4, 4800);
    const first = await draftFor(d.id, -8);
    expect(amounts(first)).toEqual([["minimum_pay", 1000]]);
    expect((first.minimumPay as { tripsToCome: string[] }).tripsToCome).toHaveLength(1);
    await missed(first.id, 0);
    await ok(approve(first.id));
    const second = await draftFor(d.id, -1);
    // Half of it, 1,200, was driven in the week made up by 1,000; the other half counts now.
    expect(amounts(second)).toEqual([
      ["trip_pay", 2400],
      ["minimum_pay_credit", -1000],
    ]);
    expect(second).toMatchObject({ netPay: 1400, minimumPay: { counted: 1200, credited: 1000, topUp: 0 } });
    const done = await ok(approve(second.id));
    expect(done.netPay).toBe(1400);
    // Given back once: nothing is left of the first statement's.
    await trip(d.id, -9, -9, 200);
    const third = await draftFor(d.id, 0, 1);
    expect(amounts(third).some(([k]) => k === "minimum_pay_credit")).toBe(false);
  });

  it("covers a trip the office held over, and one driven when the minimum was off again", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000 });
    const held = await trip(d.id, -13, -9, 1000);
    const first = await draftFor(d.id, -8);
    await ok(
      send(owner, "POST", `/v1/settlements/${first.id}/holds`, {
        itemKey: `trip:${held.id}:${d.id}`,
        held: true,
      }),
    );
    expect(await missed(first.id, 0)).toMatchObject({ minimumPay: { topUp: 1000 } });
    await ok(approve(first.id));
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/minimum-pay`, { basis: "none" }));
    const second = await draftFor(d.id, -1);
    expect(second.minimumPay).toBeNull();
    expect(amounts(second)).toEqual([
      ["trip_pay", 500],
      ["minimum_pay_credit", -500],
    ]);
  });

  it("gives nothing back when the terms say so", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000, creditsLaterTrips: false });
    await trip(d.id, -11, -4, 4800);
    const first = await draftFor(d.id, -8);
    await missed(first.id, 0);
    await ok(approve(first.id));
    expect(amounts(await draftFor(d.id, -1))).toEqual([["trip_pay", 2400]]);
  });

  it("doesn't use up the minimum of the week it is paid in", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000 });
    await trip(d.id, -14, -10, 3000);
    const late = await trip(d.id, -9, -8, 1000);
    const first = await draftFor(d.id, -8);
    await hold(first.id, late.id, d.id);
    expect(await ok(approve(first.id))).toMatchObject({ netPay: 1500 });
    await trip(d.id, -6, -2, 1000);
    // As if it had been paid on time: 500 of this week's own, made up to 1,000.
    expect(await draftFor(d.id, -1)).toMatchObject({
      netPay: 1500,
      minimumPay: { counted: 500, topUp: 500 },
    });
  });

  it("goes by what was made up for its days when the switch changes in between", async () => {
    for (const was of [true, false]) {
      const d = await newDriver();
      await terms(d.id, { basis: "pay", amount: 1000, creditsLaterTrips: was });
      const late = await trip(d.id, -13, -9, 2000);
      const first = await draftFor(d.id, -8);
      await hold(first.id, late.id, d.id);
      await missed(first.id, 0);
      expect(await ok(approve(first.id))).toMatchObject({ netPay: 1000 });
      await terms(d.id, { basis: "pay", amount: 1000, creditsLaterTrips: !was });
      const second = await missed((await draftFor(d.id, -1)).id, 0);
      // Given back, it is no work of this week; kept, it is.
      expect(second, `was ${was}`).toMatchObject(
        was
          ? { netPay: 1000, minimumPay: { counted: 0, credited: 1000, topUp: 1000 } }
          : { netPay: 1000, minimumPay: { counted: 1000, credited: 0, topUp: 0 } },
      );
    }
  });

  it("gives back only to the statement that made its days up", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000 });
    await trip(d.id, -21, -17, 1500);
    const late = await trip(d.id, -16, -15, 1000);
    const first = await draftFor(d.id, -15);
    await hold(first.id, late.id, d.id);
    await ok(approve(first.id));
    // Two weeks, the first of them on the statement before: only the second is made up.
    const wide = await draftFor(d.id, -8, 14);
    await hold(wide.id, late.id, d.id);
    expect(await missed(wide.id, 0)).toMatchObject({ minimumPay: { topUp: 1000 } });
    await ok(approve(wide.id));
    const s = await missed((await draftFor(d.id, -1)).id, 0);
    expect((s.lines as Line[]).filter((l) => l.kind === "minimum_pay_credit").map((l) => l.amount)).toEqual([
      -250,
    ]);
    expect(s).toMatchObject({ netPay: 1250 });
  });

  it("waits for the trip's miles when miles were made up, whatever the terms are now", async () => {
    const d = await newDriver({ payRates: { payMethod: "flat", flatPerTrip: 800 } });
    await terms(d.id, { basis: "miles", miles: 2000 });
    const late = await trip(d.id, -13, -9, 1000);
    await t.db.update(tripTable).set({ loadedMiles: null }).where(eq(tripTable.id, late.id));
    const first = await draftFor(d.id, -8);
    await hold(first.id, late.id, d.id);
    await missed(first.id, 0);
    await ok(approve(first.id));
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/minimum-pay`, { basis: "none" }));
    const second = await draftFor(d.id, -1);
    expect(second.incompleteTripIds).toEqual([late.id]);
    await refused(approve(second.id), 409, "pay-incomplete");
  });
});

describe("the days guaranteed", () => {
  it("are asked about for someone hired or gone partway too", async () => {
    for (const extra of [
      { hiredOn: day(-4) },
      { hiredOn: day(-1) },
      { hiredOn: day(-90), terminatedOn: day(-4) },
    ]) {
      const d = await newDriver(extra);
      await terms(d.id, { basis: "pay", amount: 1000 });
      const s = await draftFor(d.id);
      expect(s.minimumPay).toMatchObject({ needsReview: true });
      await refused(approve(s.id), 409, "minimum-pay-review");
    }
  });

  it("are never those of an earlier statement", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000 });
    const first = await draftFor(d.id, -8);
    await missed(first.id, 0);
    await ok(approve(first.id));
    expect(await draftFor(d.id, -1, 14)).toMatchObject({ minimumPay: { minimum: 1000, topUp: 1000 } });
  });

  it("are never those paid on the statement of whoever they settled through", async () => {
    const boss = await newDriver({ classification: "owner_operator" });
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000 });
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { settlesThroughDriverId: boss.id }));
    expect(await ok(send(owner, "GET", `/v1/drivers/${d.id}/minimum-pay`))).toMatchObject({
      own: { amount: 1000 },
      effective: null,
    });
    await trip(d.id, -6, -2, 4000);
    await ok(approve((await draftFor(boss.id)).id));
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { settlesThroughDriverId: null }));
    expect(await draftFor(d.id)).toMatchObject({ netPay: 0, minimumPay: { minimum: 0, topUp: 0 } });
  });

  it("of a pay period are its share on a statement off the schedule", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1400, per: "period" });
    expect(await draftFor(d.id, -1, 2)).toMatchObject({ minimumPay: { minimum: 400 } });
  });

  it("aren't filled by a trip that never moved, or one nobody closed", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000 });
    const off = await trip(d.id, -7, -3, 1000);
    await t.db
      .update(tripStop)
      .set({ actualArrival: null, actualDeparture: null, arrivalSource: null, departureSource: null })
      .where(eq(tripStop.tripId, off.id));
    await t.db
      .update(tripTable)
      .set({
        startedAt: null,
        deliveredAt: null,
        completedAt: null,
        completedBy: null,
        cancelledAt: at(-3, 14),
        cancelledBy: driverPrincipal,
        cancelReason: "customer_cancelled",
      })
      .where(eq(tripTable.id, off.id));
    const s = await draftFor(d.id);
    expect(s.minimumPay).toMatchObject({ topUp: 1000, needsReview: true });
    expect((s.minimumPay as Rec).daysWithoutTrip).toHaveLength(7);

    const e = await newDriver();
    await terms(e.id, { basis: "pay", amount: 1000 });
    const open = await trip(e.id, -30, -28, 1000);
    await t.db
      .update(tripTable)
      .set({ deliveredAt: null, completedAt: null, completedBy: null })
      .where(eq(tripTable.id, open.id));
    expect((await draftFor(e.id)).minimumPay).toMatchObject({ needsReview: true, tripsToCome: [open.id] });
  });

  it("don't lose their minimum to a change dated later", async () => {
    const d = await newDriver();
    await terms(d.id, { basis: "pay", amount: 1000 });
    const put = (body: Record<string, unknown>) =>
      send(owner, "PUT", `/v1/drivers/${d.id}/minimum-pay`, { basis: "pay", amount: 1200, ...body });
    await refused(put({ startsOn: day(3) }), 400, "validation");
    expect(await ok(put({}))).toMatchObject({ own: { amount: 1200, startsOn: day(-30) } });
  });
});
