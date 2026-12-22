import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checks } from "../../src/accounting/reports.js";
import { loadStop, terminal } from "../../src/db/schema/index.js";
import { scanFactoring } from "../../src/factoring/scan.js";
import { scanReceivables } from "../../src/receivables/scan.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A terminal's or stop's time zone is any name Node knows. The database
// refuses some of them (US/Central, Asia/Calcutta) and reads an offset
// backwards (-05:00 as five hours ahead), so every "which day was this" asked
// of it must come out the same as for a name both know.

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let customerId: string;
let vendorId: string;
let terminalId: string;
let driverId: string;
let truckId: string;
let pickup: string;
let delivery: string;
const A = "/v1/accounting";

const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
const month = (back: number, day: number) =>
  new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 - back, day))
    .toISOString()
    .slice(0, 10);
const next = (day: string) => new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
const startsOn = month(1, 1);
const monthEnd = month(0, 0);
const the14th = month(1, 14);
const the15th = month(1, 15);

// [zone, an instant of the 15th late enough there to be the 16th in UTC].
const ZONES = [
  ["America/Chicago", "T03:30:00Z"],
  ["US/Central", "T03:30:00Z"],
  ["-05:00", "T03:30:00Z"],
] as const;

function send(method: string, path: string, body?: unknown) {
  return t.app.request(path, {
    method,
    headers: { ...owner, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as Rec;
}
const setZone = (zone: string) =>
  t.db.update(terminal).set({ timezone: zone }).where(eq(terminal.id, terminalId));

async function invoiceFor(amount: number) {
  const l = await ok(
    send("POST", "/v1/loads", {
      customerId,
      kind: "administrative",
      rateItems: [{ type: "other", description: "Work", amount }],
    }),
    201,
  );
  return ok(send("POST", "/v1/invoices", { loadId: l.id, invoicedOn: month(1, 10) }), 201);
}
const freight = (day: string, zones: [string, string] = ["America/Chicago", "America/Chicago"]) =>
  ok(
    send("POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: pickup, timezone: zones[0], appointmentStart: `${day}T23:30` },
        {
          type: "delivery",
          facilityId: delivery,
          timezone: zones[1],
          appointmentStart: `${next(day)}T23:30`,
        },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "zn-owner", password: PASSWORD, roles: ["owner"] });
  owner = (await accessTokenFor(t, "zn-owner")).headers;
  customerId = (await ok(send("POST", "/v1/customers", { name: "Zone broker" }), 201)).id;
  const place = async (name: string) =>
    (
      await ok(
        send("POST", "/v1/facilities", {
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
  terminalId = (
    await ok(
      send("POST", "/v1/terminals", {
        name: "Home",
        // The route takes such a name: fleets have them saved.
        timezone: "US/Central",
        isDefault: true,
        payRates: {
          loadedRatePerMile: 0.5,
          deadheadRatePerMile: 0,
          extraStopFee: 0,
          detentionRatePerHour: 0,
          freeDwellMinutes: 1000,
          lateGraceMinutes: 1000,
        },
      }),
      201,
    )
  ).id;
  await setZone("America/Chicago");
  driverId = (await ok(send("POST", "/v1/drivers", { name: "Zone driver", terminalId }), 201)).id;
  truckId = (await ok(send("POST", "/v1/trucks", { unitNumber: "ZN-1" }), 201)).id;
  await ok(send("POST", `${A}/books`, { startsOn }), 201);
  vendorId = (await ok(send("POST", `${A}/vendors`, { name: "Zone shop" }), 201)).id;
});
afterAll(async () => {
  await t?.stop();
});

describe("a default terminal in a zone the database does not know, or reads backwards", () => {
  it("ages receivables and payables by the fleet's day", async () => {
    const inv = await invoiceFor(100);
    await ok(send("POST", `/v1/invoices/${inv.id}/void`, { reason: "Wrong" }));
    const gone = await invoiceFor(40);
    const pay = await ok(
      send("POST", "/v1/payments", {
        customerId,
        method: "check",
        receivedOn: month(1, 11),
        amount: 70,
        applications: [{ invoiceId: gone.id, amount: 40 }],
      }),
      201,
    );
    await ok(send("POST", `/v1/payments/${pay.id}/void`, { reason: "NSF" }));
    const { items } = (await ok(send("GET", `${A}/accounts`))) as unknown as { items: Rec[] };
    const repairs = items.find((a) => a.number === "6400")?.id;
    const bill = await ok(
      send("POST", `${A}/bills`, {
        vendorId,
        billNumber: "Z-1",
        billedOn: month(1, 10),
        lines: [{ amount: 55, accountId: repairs }],
      }),
      201,
    );
    await ok(send("POST", `${A}/bills/${bill.id}/void`, { reason: "Not ours" }));
    for (const [zone, time] of ZONES) {
      await setZone(zone);
      const at = sql`${next(the15th) + time}::timestamptz`;
      await t.db.execute(sql`update invoice set voided_at = ${at} where id = ${inv.id}`);
      await t.db.execute(sql`update payment set voided_at = ${at} where id = ${pay.id}`);
      await t.db.execute(
        sql`update payment_application set reversed_at = ${at} where payment_id = ${pay.id}`,
      );
      await t.db.execute(sql`update bill set voided_at = ${at} where id = ${bill.id}`);
      const owed = async (asOf: string) =>
        (await ok(send("GET", `/v1/receivables/aging?asOf=${asOf}`))).totals;
      // Until the 14th: the first invoice stands, the second is paid, 30 is left over.
      expect(await owed(the14th), zone).toMatchObject({ total: 100, credit: 30 });
      expect(await owed(the15th), zone).toMatchObject({ total: 40, credit: 0 });
      const due = async (asOf: string) => (await ok(send("GET", `${A}/payables/aging?asOf=${asOf}`))).totals;
      expect(await due(the14th), zone).toMatchObject({ total: 55 });
      expect(await due(the15th), zone).toMatchObject({ total: 0 });
      const records = async (asOf: string) =>
        new Map((await t.db.transaction((tx) => checks(tx, asOf))).map((c) => [c.rule, c.records]));
      const before = await records(the14th);
      expect([before.get("ar"), before.get("customer_credit"), before.get("ap")], zone).toEqual([
        100, 30, 55,
      ]);
      const after = await records(the15th);
      expect([after.get("ar"), after.get("customer_credit"), after.get("ap")], zone).toEqual([40, 0, 0]);
      expect(await ok(send("GET", `/v1/customers/${customerId}/account`)), zone).toMatchObject({
        openBalance: 40,
      });
    }
  });

  it("closes a month on the fleet's days", async () => {
    const load = await freight(month(1, 20));
    const trip = await ok(
      send("POST", "/v1/trips", {
        truckId,
        driverId,
        loadedMiles: 400,
        deadheadMiles: 0,
        stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
      }),
      201,
    );
    await ok(send("PUT", `/v1/trips/${trip.id}/dispatch`));
    for (const [i, s] of (trip.stops as Rec[]).entries()) {
      const path = `/v1/trips/${trip.id}/stops/${s.id}`;
      await ok(send("PATCH", path, { actualArrival: `${month(1, 20 + i)}T14:00:00Z` }));
      await ok(send("PATCH", path, { actualDeparture: `${month(1, 20 + i)}T15:00:00Z` }));
    }
    await ok(send("PUT", `/v1/trips/${trip.id}/completion`));
    for (const [zone, time] of ZONES) {
      await setZone(zone);
      // The month's last evening there, the next month in UTC.
      const at = `${next(monthEnd)}${time}`;
      await t.db.execute(sql`update trip set delivered_at = ${at}::timestamptz where id = ${trip.id}`);
      await t.db.execute(sql`update trip_stop set actual_departure = ${at}::timestamptz
        where trip_id = ${trip.id} and position = 2`);
      expect(await ok(send("GET", `${A}/close`)), zone).toMatchObject({
        through: monthEnd,
        unbilled: { loads: 1, amount: 1000 },
        unsettled: { trips: 1, amount: 200 },
      });
      const miles = async (from: string, to: string, groupBy: string) =>
        (
          (await ok(
            send("GET", `${A}/reports/profit-and-loss?from=${from}&to=${to}&groupBy=${groupBy}`),
          )) as unknown as { groups: Array<{ key: string | null; miles: number }> }
        ).groups.filter((g) => g.miles);
      expect(await miles(startsOn, today, "month"), zone).toMatchObject([
        { key: monthEnd.slice(0, 7), miles: 400 },
      ]);
      expect(await miles(monthEnd, monthEnd, "truck"), zone).toMatchObject([{ key: truckId, miles: 400 }]);
      expect(await miles(next(monthEnd), today, "truck"), zone).toEqual([]);
    }
  });

  it("runs the daily scans at the fleet's hour", async () => {
    const days = ["2026-11-10", "2026-11-11", "2026-11-12"];
    const setting = async (key: string) =>
      (await t.db.execute(sql`select value from tenant_setting where key = ${key}`)).rows[0]?.value;
    for (const [i, zone] of ["America/Chicago", "US/Central", "-06:00"].entries()) {
      await setZone(zone);
      // 05:30 there, then 06:30.
      for (const [time, ran] of [
        ["T11:30:00Z", false],
        ["T12:30:00Z", true],
      ] as const) {
        const now = new Date(`${days[i]}${time}`);
        await scanReceivables(t.db, now);
        await scanFactoring(t.db, now);
        for (const key of ["receivables_scan", "factoring_scan"])
          expect((await setting(key)) === days[i], `${key} in ${zone} at ${time}`).toBe(ran);
      }
    }
  });
});

describe("a stop in such a zone", () => {
  it("is found by its local pickup date, with every other load", async () => {
    const day = "2027-03-09";
    const ids: string[] = [];
    // 23:30 there is the 10th in UTC; +05:30 is still the 9th.
    for (const zone of ["America/Chicago", "US/Central", "-05:00", "+05:30"])
      ids.push((await freight(day, [zone, "America/Chicago"])).id);
    const found = async (query: string) =>
      ((await ok(send("GET", `/v1/loads?limit=200&${query}`))) as unknown as { items: Rec[] }).items
        .map((l) => l.id)
        .filter((id) => ids.includes(id))
        .sort();
    const all = [...ids].sort();
    expect(await found(`pickupFrom=${day}&pickupTo=${day}`)).toEqual(all);
    expect(await found(`pickupFrom=${day}`)).toEqual(all);
    expect(await found(`pickupTo=${day}`)).toEqual(all);
    expect(await found("pickupFrom=2027-03-10")).toEqual([]);
    expect(await found("pickupTo=2027-03-08")).toEqual([]);
    expect(await found("pickupFrom=0001-01-01&pickupTo=9999-12-31")).toEqual(all);
    const zones = await t.db.select({ z: loadStop.timezone }).from(loadStop).where(eq(loadStop.position, 1));
    expect(zones.map((r) => r.z)).toContain("US/Central");
  });
});
