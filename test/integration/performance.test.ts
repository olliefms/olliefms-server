import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  load as loadTable,
  tripStop as tripStopTable,
  trip as tripTable,
} from "../../src/db/schema/index.js";
import type { Role } from "../../src/idp/roles.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// How the company did (docs/design/performance.md): each record counts once, on
// its own day where the company is, and only for who may read it.

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type OnTime = { onTime: number; of: number };
type Work = {
  trips: number;
  tripsWithoutMiles: number;
  loadedMiles: number;
  emptyMiles: number;
  pickups: OnTime;
  deliveries: OnTime;
};
type Revenue = { total: number; loads: number; loadsWithoutRevenue: number };
type Part = {
  from: string;
  to: string;
  work?: Work;
  revenue?: Revenue;
  spending?: { total: number; byCategory: Record<string, number> };
};
type Body = {
  timeZone: string;
  current: Part;
  previous: Part;
  series: Part[];
  trucks?: Array<Work & { id: string; unitNumber: string }>;
  customers?: Array<Revenue & { id: string; name: string }>;
};

let t: TestApp;
const as: Record<"owner" | "dispatcher" | "billing" | "safety" | "driver", H> = {} as never;
let acme: string;
let zenith: string;
let dallas: string;
let memphis: string;
let driverId: string;
let busy: string;
let idle: string;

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
const read = (h: H, query = "from=2026-03-02&to=2026-03-15") =>
  ok<Body>(send(h, "GET", `/v1/performance?${query}`));

// A load run by the busy truck: picked up and delivered at these times, each
// stop booked for an hour before `late` minutes had passed.
async function run(o: {
  pickup: string;
  delivery: string;
  lateMinutes?: number;
  // false: only when it left is known.
  seen?: boolean;
  rate?: number;
  customer?: string;
  miles?: [number, number] | null;
}) {
  const at = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();
  const load = await ok(
    send(as.owner, "POST", "/v1/loads", {
      customerId: o.customer ?? acme,
      stops: [
        { type: "pickup", facilityId: dallas, appointmentStart: o.pickup },
        { type: "delivery", facilityId: memphis, appointmentStart: at(o.delivery, -(o.lateMinutes ?? 0)) },
      ],
      rateItems: o.rate === undefined ? [] : [{ type: "linehaul", amount: o.rate }],
    }),
    201,
  );
  const trip = await ok(
    send(as.owner, "POST", "/v1/trips", {
      truckId: busy,
      driverId,
      ...(o.miles === null ? {} : { loadedMiles: o.miles?.[0] ?? 450, deadheadMiles: o.miles?.[1] ?? 50 }),
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  await ok(send(as.owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
  const [from, to] = trip.stops as [Rec, Rec];
  for (const [stop, time] of [
    [from, o.pickup],
    [to, o.delivery],
  ] as const)
    await ok(
      send(as.owner, "PATCH", `/v1/trips/${trip.id}/stops/${stop.id}`, {
        actualArrival: time,
        actualDeparture: o.seen === false ? time : new Date(Date.parse(time) + 60_000).toISOString(),
      }),
    );
  return { load, trip };
}

beforeAll(async () => {
  t = await testApp();
  for (const role of ["owner", "dispatcher", "billing", "safety", "driver"] as Role[]) {
    await createUser(t, { username: `pf-${role}`, password: PASSWORD, roles: [role] });
    as[role as keyof typeof as] = (await accessTokenFor(t, `pf-${role}`)).headers;
  }
  const o = as.owner;
  await ok(
    send(o, "POST", "/v1/terminals", { name: "Home", timezone: "America/Chicago", isDefault: true }),
    201,
  );
  acme = (await ok(send(o, "POST", "/v1/customers", { name: "Acme" }), 201)).id;
  zenith = (await ok(send(o, "POST", "/v1/customers", { name: "Zenith" }), 201)).id;
  const place = async (city: string, state: string, lat: number, lng: number) =>
    (
      await ok(
        send(o, "POST", "/v1/facilities", {
          name: city,
          address: { line1: "1 Main St", city, state },
          timezone: "America/Chicago",
          lat,
          lng,
        }),
        201,
      )
    ).id;
  dallas = await place("Dallas", "TX", 32.78, -96.8);
  memphis = await place("Memphis", "TN", 35.15, -90.05);
  driverId = (await ok(send(o, "POST", "/v1/drivers", { name: "Dee" }), 201)).id;
  busy = (await ok(send(o, "POST", "/v1/trucks", { unitNumber: "101" }), 201)).id;
  idle = (await ok(send(o, "POST", "/v1/trucks", { unitNumber: "102" }), 201)).id;
});
afterAll(async () => {
  await t?.stop();
});

describe("GET /v1/performance", () => {
  it("counts each record once, on its own day, beside the days before", async () => {
    // The days before: Feb 16 to Mar 1.
    await run({ pickup: "2026-02-20T15:00:00Z", delivery: "2026-02-21T15:00:00Z", rate: 700 });
    // Delivered at 11:30 pm on Mar 1 in Chicago, which is Mar 2 in UTC.
    await run({ pickup: "2026-03-01T15:00:00Z", delivery: "2026-03-02T05:30:00Z", rate: 300 });
    await run({ pickup: "2026-03-03T15:00:00Z", delivery: "2026-03-04T15:00:00Z", rate: 1000.1 });
    // Late, and across the change of the clocks into the second week.
    await run({
      pickup: "2026-03-07T15:00:00Z",
      delivery: "2026-03-09T15:00:00Z",
      lateMinutes: 20,
      rate: 2000.2,
      customer: zenith,
      miles: [500.5, 0],
    });
    // Half an hour after the last day ended.
    await run({ pickup: "2026-03-15T15:00:00Z", delivery: "2026-03-16T05:30:00Z", rate: 9000 });
    // Never priced, and no miles.
    const bare = await run({ pickup: "2026-03-10T15:00:00Z", delivery: "2026-03-11T15:00:00Z", miles: null });
    // The routing service may fill miles in: this one has none.
    await t.db
      .update(tripTable)
      .set({ loadedMiles: null, loadedMilesSource: null, deadheadMiles: null, deadheadMilesSource: null })
      .where(eq(tripTable.id, bare.trip.id));

    const body = await read(as.owner);
    expect(body.timeZone).toBe("America/Chicago");
    expect(body.previous).toMatchObject({ from: "2026-02-16", to: "2026-03-01" });
    expect(body.previous.work).toMatchObject({ trips: 2, loadedMiles: 900, emptyMiles: 100 });
    expect(body.previous.revenue).toEqual({ total: 1000, loads: 2, loadsWithoutRevenue: 0 });
    expect(body.current.work).toEqual({
      trips: 3,
      tripsWithoutMiles: 1,
      loadedMiles: 950.5,
      emptyMiles: 50,
      // Mar 3, 7, 10 and 15, though the last of them was delivered later.
      pickups: { onTime: 4, of: 4 },
      deliveries: { onTime: 2, of: 3 },
    });
    expect(body.current.revenue).toEqual({ total: 3000.3, loads: 3, loadsWithoutRevenue: 1 });
    expect(body.series.map(({ from, to, work, revenue }) => [from, to, work?.trips, revenue?.total])).toEqual(
      [
        ["2026-03-02", "2026-03-08", 1, 1000.1],
        ["2026-03-09", "2026-03-15", 2, 2000.2],
      ],
    );
    expect(body.trucks?.map((u) => [u.id, u.unitNumber, u.trips, u.loadedMiles])).toEqual([
      [busy, "101", 3, 950.5],
      [idle, "102", 0, 0],
    ]);
    expect(body.customers).toEqual([
      { id: zenith, name: "Zenith", total: 2000.2, loads: 1, loadsWithoutRevenue: 0 },
      { id: acme, name: "Acme", total: 1000.1, loads: 2, loadsWithoutRevenue: 1 },
    ]);
  });

  it("lets a customer, a load or a stop have a grace, past stops included, and leaves out arrivals nobody saw", async () => {
    const { id: loose } = await ok(send(as.owner, "POST", "/v1/customers", { name: "Loose" }), 201);
    const day = (n: number) => `2026-10-${n}T15:00:00Z`;
    const one = await run({ pickup: day(10), delivery: day(11), lateMinutes: 90, customer: loose });
    await run({ pickup: day(12), delivery: day(13), lateMinutes: 91, customer: loose });
    await run({ pickup: day(14), delivery: day(15), lateMinutes: 600, customer: loose, seen: false });
    const october = async () =>
      (await read(as.owner, "from=2026-10-01&to=2026-10-31")).current.work?.deliveries;
    const lateOf = async () => {
      const trip = await ok(send(as.owner, "GET", `/v1/trips/${one.trip.id}`));
      return (trip.stops as Rec[])[1];
    };
    expect(await october()).toEqual({ onTime: 0, of: 2 });
    expect(await lateOf()).toMatchObject({ lateMinutes: 90, arrivalGrace: { minutes: 0, source: null } });

    const customer = await ok(send(as.owner, "PATCH", `/v1/customers/${loose}`, { arrivalGraceMinutes: 90 }));
    expect(customer.arrivalGraceMinutes).toBe(90);
    expect(await october()).toEqual({ onTime: 1, of: 2 });
    expect(await lateOf()).toMatchObject({
      lateMinutes: 0,
      arrivalGrace: { minutes: 90, source: "customer" },
    });

    // The load's own wins, a stop's over that; 0 is a strict one.
    const set = (path: string, arrivalGraceMinutes: number | null) =>
      ok(send(as.owner, "PATCH", `/v1/loads/${one.load.id}${path}`, { arrivalGraceMinutes }));
    await set("", 0);
    expect(await october()).toEqual({ onTime: 0, of: 2 });
    const delivery = (one.load.stops as Rec[])[1]?.id;
    const after = await set(`/stops/${delivery}`, 240);
    expect(after.arrivalGraceMinutes).toBe(0);
    expect(after.stops).toMatchObject([
      { arrivalGraceMinutes: null, arrivalGrace: { minutes: 0, source: "load" } },
      { arrivalGraceMinutes: 240, arrivalGrace: { minutes: 240, source: "stop" } },
    ]);
    expect(await october()).toEqual({ onTime: 1, of: 2 });
    await set(`/stops/${delivery}`, null);
    await set("", null);
    expect(await lateOf()).toMatchObject({ arrivalGrace: { minutes: 90, source: "customer" } });

    // The booked time stays, and bad values are refused.
    expect((await lateOf())?.appointmentStart).toBe("2026-10-11T08:30:00-05:00");
    for (const bad of [-1, 10_081, 1.5])
      await ok(send(as.owner, "PATCH", `/v1/customers/${loose}`, { arrivalGraceMinutes: bad }), 400);

    // Billing doesn't close it: it changes no money.
    await ok(
      send(as.owner, "PATCH", `/v1/loads/${one.load.id}`, { rateItems: [{ type: "linehaul", amount: 5 }] }),
    );
    await ok(send(as.owner, "POST", "/v1/invoices", { loadId: one.load.id, invoicedOn: "2026-10-20" }), 201);
    expect((await set("", 30)).arrivalGraceMinutes).toBe(30);
  });

  it("counts an administrative load and a truck ordered and not used, and no other cancelled one", async () => {
    const before = await read(as.owner, "from=2026-04-01&to=2026-04-30");
    expect(before.current.revenue).toEqual({ total: 0, loads: 0, loadsWithoutRevenue: 0 });
    const administrative = await ok(
      send(as.owner, "POST", "/v1/loads", {
        customerId: acme,
        kind: "administrative",
        rateItems: [{ type: "other", amount: 150 }],
      }),
      201,
    );
    const ordered = async (reason: string) => {
      const { id } = await ok(
        send(as.owner, "POST", "/v1/loads", {
          customerId: acme,
          stops: [
            { type: "pickup", facilityId: dallas, appointmentStart: "2026-04-10T15:00:00Z" },
            { type: "delivery", facilityId: memphis, appointmentStart: "2026-04-11T15:00:00Z" },
          ],
          rateItems: [{ type: "tonu", amount: 250 }],
        }),
        201,
      );
      await ok(send(as.owner, "PUT", `/v1/loads/${id}/cancellation`, { reason }));
      await t.db
        .update(loadTable)
        .set({ cancelledAt: sql`'2026-04-10T16:00:00Z'` })
        .where(eq(loadTable.id, id));
    };
    await ordered("tonu");
    await ordered("weather");
    await t.db
      .update(loadTable)
      .set({ createdAt: new Date("2026-04-02T12:00:00Z") })
      .where(eq(loadTable.id, administrative.id));
    const after = await read(as.owner, "from=2026-04-01&to=2026-04-30");
    expect(after.current.revenue).toEqual({ total: 400, loads: 2, loadsWithoutRevenue: 0 });

    // Once invoiced it is the invoice's day that counts, and it counts once.
    await ok(
      send(as.owner, "POST", "/v1/invoices", { loadId: administrative.id, invoicedOn: "2026-05-05" }),
      201,
    );
    expect((await read(as.owner, "from=2026-04-01&to=2026-04-30")).current.revenue?.total).toBe(250);
    expect((await read(as.owner, "from=2026-05-05&to=2026-05-05")).current.revenue?.total).toBe(150);
  });

  it("counts only the fee of a truck ordered and not used, until it is invoiced", async () => {
    const { id } = await ok(
      send(as.owner, "POST", "/v1/loads", {
        customerId: acme,
        stops: [
          { type: "pickup", facilityId: dallas, appointmentStart: "2026-07-10T15:00:00Z" },
          { type: "delivery", facilityId: memphis, appointmentStart: "2026-07-11T15:00:00Z" },
        ],
        rateItems: [{ type: "linehaul", amount: 5000 }],
      }),
      201,
    );
    await ok(send(as.owner, "PUT", `/v1/loads/${id}/cancellation`, { reason: "tonu" }));
    await t.db
      .update(loadTable)
      .set({ cancelledAt: sql`'2026-07-10T16:00:00Z'` })
      .where(eq(loadTable.id, id));
    const july = async () => (await read(as.owner, "from=2026-07-01&to=2026-07-31")).current.revenue;
    expect(await july()).toEqual({ total: 0, loads: 1, loadsWithoutRevenue: 1 });
    await ok(send(as.owner, "PATCH", `/v1/loads/${id}`, { rateItems: [{ type: "tonu", amount: 250 }] }));
    expect(await july()).toEqual({ total: 250, loads: 1, loadsWithoutRevenue: 0 });
  });

  it("counts an invoiced load with no delivery recorded, and miles that are half known", async () => {
    const august = () => read(as.owner, "from=2026-08-01&to=2026-08-31");
    const { load, trip } = await run({
      pickup: "2026-08-03T15:00:00Z",
      delivery: "2026-08-04T15:00:00Z",
      rate: 777,
    });
    await ok(send(as.owner, "POST", "/v1/invoices", { loadId: load.id, invoicedOn: "2026-08-20" }), 201);
    expect((await august()).current.revenue).toEqual({ total: 777, loads: 1, loadsWithoutRevenue: 0 });
    await t.db
      .update(tripTable)
      .set({ loadedMiles: null, loadedMilesSource: null })
      .where(eq(tripTable.id, trip.id));
    expect((await august()).current.work).toMatchObject({ trips: 1, tripsWithoutMiles: 1, emptyMiles: 50 });
    // As a load moved from v2 without its trip.
    await t.db.delete(tripStopTable).where(eq(tripStopTable.tripId, trip.id));
    const { current } = await read(as.owner, "from=2026-08-20&to=2026-08-20");
    expect(current.revenue).toEqual({ total: 777, loads: 1, loadsWithoutRevenue: 0 });
  });

  it("adds up approved expenses the company carries", async () => {
    const spend = async (amount: number, more: object, approve = true) => {
      const { id } = await ok(
        send(as.owner, "POST", "/v1/expenses", {
          category: "fuel",
          amount,
          incurredOn: "2026-06-03",
          paidBy: "company",
          chargeTo: "fleet",
          ...more,
        }),
        201,
      );
      if (approve)
        await ok(
          send(as.owner, "POST", `/v1/expenses/${id}/review`, {
            decision: "approve",
            waiveDocuments: { reason: "test" },
          }),
        );
    };
    await spend(400.25, {});
    await spend(99.75, { category: "toll" });
    await spend(5000, {}, false);
    await spend(6000, { chargeTo: "driver", driverId });
    await spend(7000, { incurredOn: "2026-06-08" });
    const { current, previous } = await read(as.owner, "from=2026-06-01&to=2026-06-07");
    expect(current.spending).toEqual({ total: 500, byCategory: { fuel: 400.25, toll: 99.75 } });
    expect(previous.spending).toEqual({ total: 0, byCategory: {} });

    await ok(
      send(as.owner, "PATCH", "/v1/settings/features", {
        expenses: false,
        ifta: false,
        carrier_statements: false,
      }),
    );
    expect((await read(as.owner)).current.spending).toBeUndefined();
    await ok(
      send(as.owner, "PATCH", "/v1/settings/features", {
        expenses: true,
        ifta: true,
        carrier_statements: true,
      }),
    );
  });

  it("gives each person what they may read", async () => {
    const has = async (h: H) => {
      const { current, trucks, customers } = await read(h);
      return [!!current.work, !!current.revenue, !!current.spending, !!trucks, !!customers];
    };
    expect(await has(as.owner)).toEqual([true, true, true, true, true]);
    expect(await has(as.dispatcher)).toEqual([true, true, true, true, true]);
    expect(await has(as.billing)).toEqual([true, true, true, false, true]);
    for (const h of [as.driver, as.safety])
      expect((await send(h, "GET", "/v1/performance")).status).toBe(403);
    expect((await t.app.request("/v1/performance")).status).toBe(401);
  });

  it("is the last 28 whole days unless told, and refuses days that make no sense", async () => {
    const { current, series } = await read(as.owner, "");
    expect((Date.parse(current.to) - Date.parse(current.from)) / 86_400_000).toBe(27);
    expect(Date.parse(current.to)).toBeLessThan(Date.now());
    expect(series).toHaveLength(4);
    for (const query of [
      "from=2026-03-02&to=2026-03-01",
      "from=2025-01-01&to=2026-03-01",
      "from=2026-01-01&to=2026-12-01&every=1",
      "to=2999-01-01",
      "from=yesterday",
      "every=0",
    ])
      expect((await send(as.owner, "GET", `/v1/performance?${query}`)).status, query).toBe(400);
  });
});
