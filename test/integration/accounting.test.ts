import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountingTickHandler } from "../../src/accounting/job.js";
import { drain } from "../../src/accounting/post.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// The books (decisions AC1 to AC16, docs/STATE_MACHINES.md section 48). The
// tests of the first describe run in order, over one set of books.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Check = { rule: string; records: number; ledger: number; difference: number; postedLater: number };
type Sheet = { accounts: Array<{ number: string; amount: number }>; total: number };

let t: TestApp;
let owner: H;
let billing: H;
let dispatcher: H;
let customerId: string;
let pickup: string;
let delivery: string;
let terminalId: string;
let n = 0;

const iso = (d: Date) => d.toISOString().slice(0, 10);
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
const monthsAgo = (k: number, dayOfMonth: number) =>
  iso(new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 - k, dayOfMonth)));
// The books start two months ago; `first` is that month, `second` the next.
const startsOn = monthsAgo(2, 1);
const first = (d: number) => monthsAgo(2, d);
const firstEnd = monthsAgo(1, 0);
const second = (d: number) => monthsAgo(1, d);
const secondEnd = monthsAgo(0, 0);
const before = monthsAgo(3, 15);
const opening = monthsAgo(2, 0);

function send(method: string, path: string, body?: unknown, who: H = owner) {
  return t.app.request(path, {
    method,
    headers: { ...who, ...(body === undefined ? {} : { "content-type": "application/json" }) },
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
  const body = (await r.json()) as { type: string; detail?: string };
  expect(body.type).toBe(`${PROBLEM}${slug}`);
  return body;
}
const A = "/v1/accounting";

async function invoiceFor(
  amount: number,
  invoicedOn: string,
  type = "other",
  extra: Record<string, unknown> = {},
) {
  const l = await ok(
    send("POST", "/v1/loads", {
      customerId,
      kind: "administrative",
      rateItems: [{ type, description: "Work", amount }],
      ...extra,
    }),
    201,
  );
  return ok(send("POST", "/v1/invoices", { loadId: l.id, invoicedOn }), 201);
}
const approve = async (e: Rec) =>
  e.status === "submitted" ? ok(send("POST", `/v1/expenses/${e.id}/review`, { decision: "approve" })) : e;
const newTruck = () => ok(send("POST", "/v1/trucks", { unitNumber: `AC-${++n}` }), 201);
const newDriver = (extra: Record<string, unknown> = {}) =>
  ok(send("POST", "/v1/drivers", { name: `AC driver ${++n}`, terminalId, ...extra }), 201);
async function deliveredTrip(driverId: string, truckId: string, on: string, miles: number, amount: number) {
  const load = await ok(
    send("POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: pickup, appointmentStart: `${on}T08:00` },
        { type: "delivery", facilityId: delivery, appointmentStart: `${on}T16:00` },
      ],
      rateItems: [{ type: "linehaul", amount }],
    }),
    201,
  );
  const trip = await ok(
    send("POST", "/v1/trips", {
      truckId,
      driverId,
      loadedMiles: miles,
      deadheadMiles: 0,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  await ok(send("PUT", `/v1/trips/${trip.id}/dispatch`));
  for (const [i, s] of (trip.stops as Rec[]).entries()) {
    const path = `/v1/trips/${trip.id}/stops/${s.id}`;
    await ok(send("PATCH", path, { actualArrival: `${on}T${i ? "20" : "14"}:00:00Z` }));
    await ok(send("PATCH", path, { actualDeparture: `${on}T${i ? "21" : "15"}:00:00Z` }));
  }
  await ok(send("PUT", `/v1/trips/${trip.id}/completion`));
  return { load, trip };
}
const accounts = async () => {
  const { items } = (await ok(send("GET", `${A}/accounts`))) as unknown as { items: Rec[] };
  return new Map(items.map((a) => [a.number as string, a]));
};
const balance = async (number: string, asOf: string, basis = "accrual") => {
  const tb = (await ok(send("GET", `${A}/reports/trial-balance?asOf=${asOf}&basis=${basis}`))) as unknown as {
    accounts: Array<{ number: string; debit: number; credit: number }>;
    totals: { debit: number; credit: number };
  };
  expect(tb.totals.debit).toBe(tb.totals.credit);
  const a = tb.accounts.find((x) => x.number === number);
  return a ? Math.round((a.debit - a.credit) * 100) / 100 : 0;
};
async function agree(asOf: string) {
  const { items } = (await ok(send("GET", `${A}/checks?asOf=${asOf}`))) as unknown as { items: Check[] };
  expect(items).toHaveLength(9);
  for (const c of items) expect(c, `${c.rule} on ${asOf}`).toMatchObject({ difference: 0 });
  return new Map(items.map((c) => [c.rule, c]));
}
const entriesOf = async (query: string) =>
  ((await ok(send("GET", `${A}/entries?${query}`))) as unknown as { items: Rec[] }).items;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "ac-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "ac-billing", password: PASSWORD, roles: ["billing"] });
  await createUser(t, { username: "ac-dispatch", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "ac-owner")).headers;
  billing = (await accessTokenFor(t, "ac-billing")).headers;
  dispatcher = (await accessTokenFor(t, "ac-dispatch")).headers;
  customerId = (await ok(send("POST", "/v1/customers", { name: "Books broker" }), 201)).id;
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
        timezone: "America/Chicago",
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
});
afterAll(async () => {
  await t?.stop();
});

describe("a fleet's books", () => {
  let oldInvoice: Rec;
  let paid: Rec;
  let driver: Rec;
  let truck: Rec;
  let hauled: { load: Rec; trip: Rec };

  it("posts nothing until they are opened", async () => {
    await refused(send("GET", `${A}/books`), 409, "books-not-open");
    await refused(send("GET", `${A}/reports/trial-balance`), 409, "books-not-open");
    await refused(send("GET", `${A}/books`, undefined, dispatcher), 403, "insufficient_scope");
    oldInvoice = await invoiceFor(400, before);
    await ok(
      send("POST", "/v1/payments", {
        customerId,
        amount: 100,
        receivedOn: before,
        method: "ach",
        applications: [{ invoiceId: oldInvoice.id, amount: 100 }],
      }),
      201,
    );
    const rows = await t.db.execute(sql`select count(*)::int as n from ledger_dirty`);
    expect(rows.rows[0]).toEqual({ n: 0 });
  });

  it("opens with what happened before as opening balances only", async () => {
    const books = await ok(send("POST", `${A}/books`, { startsOn }, billing), 201);
    expect(books).toMatchObject({ startsOn, basis: "accrual", closedThrough: null, fiscalYearStartMonth: 1 });
    await refused(send("POST", `${A}/books`, { startsOn }), 409, "accounting-state");
    // 300 still owed, 100 in the bank, and neither is revenue of these books.
    expect(await balance("1100", opening)).toBe(300);
    expect(await balance("1000", opening)).toBe(0);
    expect(await balance("3900", opening)).toBe(-300);
    expect(await balance("4030", opening)).toBe(0);
    await agree(startsOn);
    expect((await ok(send("GET", `${A}/books`))).posting).toEqual({ waiting: 0, failed: 0, failures: [] });
  });

  it("follows invoices, payments, short pays, expenses and advances by themselves", async () => {
    driver = await newDriver();
    truck = await newTruck();
    paid = await invoiceFor(1000, first(5), "linehaul");
    await ok(
      send("POST", "/v1/payments", {
        customerId,
        amount: 1200,
        receivedOn: first(20),
        method: "check",
        reference: "77",
        applications: [{ invoiceId: paid.id, amount: 950 }],
      }),
      201,
    );
    await ok(
      send("POST", `/v1/invoices/${paid.id}/adjustments`, {
        kind: "short_pay",
        amount: 50,
        reason: "late_delivery",
        adjustedOn: first(20),
      }),
      201,
    );
    const fuel = await ok(
      send("POST", "/v1/expenses", {
        category: "fuel",
        amount: 300,
        incurredOn: first(10),
        paidBy: "company",
        truckId: truck.id,
      }),
      201,
    );
    await approve(fuel);
    await ok(
      send("POST", "/v1/pay-adjustments", {
        driverId: driver.id,
        kind: "advance",
        amount: 80,
        note: "Cash",
        occurredOn: first(12),
      }),
      201,
    );
    expect(await balance("1100", first(25))).toBe(300);
    expect(await balance("2100", first(25))).toBe(-250);
    expect(await balance("4000", first(25))).toBe(-1000);
    expect(await balance("4900", first(25))).toBe(50);
    expect(await balance("5000", first(25))).toBe(300);
    expect(await balance("2050", first(25))).toBe(-300);
    expect(await balance("1210", first(25))).toBe(80);
    expect(await balance("1000", first(25))).toBe(1120);
    const checks = await agree(first(25));
    expect(checks.get("ar")).toMatchObject({ records: 300, ledger: 300 });
    expect(checks.get("customer_credit")).toMatchObject({ records: 250 });
    // On the cash basis only the money that came in is revenue.
    expect(await balance("4000", first(25), "cash")).toBe(-950);
    expect(await balance("1100", first(25), "cash")).toBe(0);
    expect(await balance("4900", first(25), "cash")).toBe(0);
    // Running the poster again writes nothing.
    const [newest] = await entriesOf("limit=1");
    await drain(t.db);
    expect((await entriesOf("limit=1"))[0]?.number).toBe(newest?.number);
  });

  it("posts from the minutely job, with nobody asking", async () => {
    const count = async () =>
      Number(((await t.db.execute(sql`select count(*) as n from ledger_entry`)).rows[0] as { n: string }).n);
    const was = await count();
    const inv = await invoiceFor(5, first(7));
    expect(await count()).toBe(was);
    await accountingTickHandler(t.db).run({} as never, new AbortController().signal as never);
    expect(await count()).toBe(was + 1);
    await ok(send("POST", `/v1/invoices/${inv.id}/void`, { reason: "Test" }));
    await accountingTickHandler(t.db).run({} as never, new AbortController().signal as never);
    expect(await count()).toBe(was + 2);
  });

  it("posts a voided invoice on the day it was voided, and a changed expense in place", async () => {
    const wrong = await invoiceFor(70, first(6));
    await ok(send("POST", `/v1/invoices/${wrong.id}/void`, { reason: "Wrong" }));
    expect(await balance("1100", first(25))).toBe(375);
    expect(await balance("1100", today)).toBe(300);
    await agree(first(25));
    await agree(today);
    const e = await ok(
      send("POST", "/v1/expenses", {
        category: "toll",
        amount: 20,
        incurredOn: first(11),
        paidBy: "company",
        truckId: truck.id,
      }),
      201,
    );
    await approve(e);
    expect(await balance("5100", first(25))).toBe(20);
    await ok(send("POST", `/v1/expenses/${e.id}/void`, { reason: "Twice" }));
    expect(await balance("5100", first(25))).toBe(0);
    const trail = await entriesOf(`sourceId=${e.id}`);
    expect(trail.map((x) => x.kind)).toEqual(["reversal", "posted"]);
    expect(trail[1]).toMatchObject({ reversedById: trail[0]?.id });
  });

  it("follows a driver's statement through approval and payment", async () => {
    hauled = await deliveredTrip(driver.id, truck.id, first(14), 400, 2000);
    const s = await ok(
      send("POST", "/v1/settlements", {
        driverId: driver.id,
        periodStart: first(8),
        periodEnd: first(18),
        payDate: first(22),
      }),
      201,
    );
    await ok(send("POST", `/v1/settlements/${s.id}/approve`));
    // 200 earned, 80 of it paid out before as an advance.
    expect(await balance("5300", first(25))).toBe(200);
    expect(await balance("1210", first(25))).toBe(0);
    expect(await balance("2200", first(25))).toBe(-120);
    expect(await balance("5300", first(25), "cash")).toBe(0);
    await agree(first(25));
    await ok(send("POST", `/v1/settlements/${s.id}/payment`, { paidOn: first(22), method: "ach" }));
    expect(await balance("2200", first(25))).toBe(0);
    expect(await balance("5300", first(25), "cash")).toBe(200);
    expect(await balance("2200", first(25), "cash")).toBe(0);
    await agree(first(25));
    await agree(first(19));
  });

  it("closes a month with its accruals, and dates later changes after it", async () => {
    await refused(send("POST", `${A}/close`, { through: first(20) }), 409, "accounting-state");
    await refused(send("POST", `${A}/close`, { through: monthsAgo(-1, 0) }), 409, "accounting-state");
    const list = await ok(send("GET", `${A}/close`));
    expect(list).toMatchObject({
      through: firstEnd,
      blockers: [],
      unbilled: { loads: 1, amount: 2000 },
      unsettled: { trips: 0, amount: 0, unknown: [] },
    });
    const close = await ok(send("POST", `${A}/close`, { note: "First month" }, billing), 201);
    expect(close).toMatchObject({ through: firstEnd, reopened: null });
    expect(await balance("4000", firstEnd)).toBe(-3000);
    expect(await balance("1150", firstEnd)).toBe(2000);
    expect(await balance("4000", second(1))).toBe(
      -1000 - (startsOn.slice(0, 4) === second(1).slice(0, 4) ? 0 : -1000),
    );
    expect(await balance("1150", second(1))).toBe(0);
    // The load is billed after all, dated in the closed month.
    const late = await ok(
      send("POST", "/v1/invoices", { loadId: hauled.load.id, invoicedOn: first(28) }),
      201,
    );
    const [entry] = await entriesOf(`sourceId=${late.id}`);
    expect(entry).toMatchObject({ entryOn: second(1), belongsOn: first(28) });
    expect(await balance("1100", firstEnd)).toBe(375);
    expect(await balance("4000", firstEnd)).toBe(-3000);
    const checks = await agree(firstEnd);
    expect(checks.get("ar")).toMatchObject({ postedLater: 2000 });
    await refused(
      send("POST", `${A}/entries`, {
        entryOn: first(9),
        memo: "Late",
        lines: [
          { accountId: (await accounts()).get("6400")?.id, debit: 5 },
          { accountId: (await accounts()).get("1590")?.id, credit: 5 },
        ],
      }),
      409,
      "accounting-state",
    );
    await refused(send("PATCH", `${A}/books`, { startsOn: before }), 409, "accounting-state");
  });

  it("reopens the month and puts late changes back on their own days", async () => {
    const reopened = await ok(send("POST", `${A}/reopen`, { reason: "One more bill" }));
    expect(reopened).toMatchObject({ through: firstEnd, reopened: { reason: "One more bill" } });
    expect(await balance("1100", firstEnd)).toBe(2375);
    expect(await balance("1150", firstEnd)).toBe(0);
    expect(await balance("4000", firstEnd)).toBe(-3000);
    expect((await agree(firstEnd)).get("ar")).toMatchObject({ postedLater: 0 });
    await refused(send("POST", `${A}/reopen`, { reason: "Again" }), 409, "accounting-state");
    await ok(send("POST", `${A}/close`, {}), 201);
    expect(await balance("4000", firstEnd)).toBe(-3000);
    expect((await ok(send("GET", `${A}/closes`))) as unknown).toMatchObject({
      items: [{ reopened: null }, { reopened: { reason: "One more bill" } }],
    });
  });

  it("puts a closed month's reversed change back too", async () => {
    // Voided now, dated today: nothing late. An expense voided is.
    const e = await ok(
      send("POST", "/v1/expenses", {
        category: "scale",
        amount: 15,
        incurredOn: second(3),
        paidBy: "company",
        truckId: truck.id,
      }),
      201,
    );
    await approve(e);
    expect(await balance("5110", secondEnd)).toBe(15);
    await ok(send("POST", `${A}/close`, {}), 201);
    await ok(send("POST", `/v1/expenses/${e.id}/void`, { reason: "Not ours" }));
    expect(await balance("5110", secondEnd)).toBe(15);
    await agree(secondEnd);
    await ok(send("POST", `${A}/reopen`, { reason: "Fix" }));
    expect(await balance("5110", secondEnd)).toBe(0);
    await agree(secondEnd);
    // And again: closing and reopening leaves it as it is.
    await ok(send("POST", `${A}/close`, {}), 201);
    await ok(send("POST", `${A}/reopen`, { reason: "Fix again" }));
    expect(await balance("5110", secondEnd)).toBe(0);
    expect(await balance("5110", today)).toBe(0);
    await agree(today);
  });

  it("moves a kind of cost to another account from a day on", async () => {
    const chart = await accounts();
    const def = await ok(
      send("POST", `${A}/accounts`, { number: "5001", name: "Reefer fuel", type: "expense" }),
      201,
    );
    await refused(
      send("POST", `${A}/accounts`, { number: "5001", name: "Again", type: "expense" }),
      409,
      "accounting-state",
    );
    await refused(send("PUT", `${A}/rules/ar`, { accountId: def.id }), 409, "accounting-state");
    await refused(
      send("PUT", `${A}/rules/expense.fuel`, { accountId: chart.get("4000")?.id }),
      409,
      "accounting-state",
    );
    await refused(
      send("PUT", `${A}/rules/expense.fuel`, { accountId: def.id, from: first(1) }),
      409,
      "accounting-state",
    );
    const e = await ok(
      send("POST", "/v1/expenses", {
        category: "fuel",
        amount: 60,
        incurredOn: second(4),
        paidBy: "company",
        truckId: truck.id,
      }),
      201,
    );
    await approve(e);
    const was = await balance("5000", secondEnd);
    await ok(send("PUT", `${A}/rules/expense.fuel`, { accountId: def.id }));
    expect(await balance("5001", secondEnd)).toBe(60);
    expect(await balance("5000", secondEnd)).toBe(was - 60);
    expect(await balance("5000", firstEnd)).toBe(300);
    await refused(send("PATCH", `${A}/accounts/${def.id}`, { archived: true }), 409, "accounting-state");
    await refused(
      send("PATCH", `${A}/accounts/${chart.get("1100")?.id}`, { archived: true }),
      409,
      "accounting-state",
    );
    expect(
      await ok(send("PATCH", `${A}/accounts/${chart.get("1100")?.id}`, { name: "Trade debtors" })),
    ).toMatchObject({
      name: "Trade debtors",
      controlledBy: "ar",
    });
  });

  it("takes manual entries, and reverses them once", async () => {
    const chart = await accounts();
    const lines = [
      { accountId: chart.get("6400")?.id, debit: 500, truckId: truck.id },
      { accountId: chart.get("1590")?.id, credit: 500 },
    ];
    const e = await ok(
      send("POST", `${A}/entries`, { entryOn: second(28), memo: "Depreciation", lines }, billing),
      201,
    );
    expect(e).toMatchObject({ kind: "manual", source: null, lines: [{ debit: 500 }, { credit: 500 }] });
    await refused(
      send("POST", `${A}/entries`, {
        entryOn: second(28),
        memo: "Off",
        lines: [lines[0], { ...lines[1], credit: 499 }],
      }),
      400,
      "validation",
    );
    await refused(
      send("POST", `${A}/entries`, {
        entryOn: second(28),
        memo: "Not by hand",
        lines: [lines[0], { accountId: chart.get("1100")?.id, credit: 500 }],
      }),
      409,
      "accounting-state",
    );
    await refused(
      send("POST", `${A}/entries`, {
        entryOn: second(28),
        memo: "Nobody",
        lines: [{ ...lines[0], truckId: customerId }, lines[1]],
      }),
      422,
      "link-unavailable",
    );
    const undone = await ok(send("POST", `${A}/entries/${e.id}/reverse`, {}), 201);
    expect(undone).toMatchObject({ kind: "reversal", reversesId: e.id, entryOn: second(28) });
    await refused(send("POST", `${A}/entries/${e.id}/reverse`, {}), 409, "accounting-state");
    const [posted] = await entriesOf(`sourceId=${paid.id}`);
    await refused(send("POST", `${A}/entries/${posted?.id}/reverse`, {}), 409, "accounting-state");
  });

  it("reports by truck with miles, a balance sheet that balances, and an account's lines", async () => {
    const pl = (await ok(
      send("GET", `${A}/reports/profit-and-loss?from=${startsOn}&to=${firstEnd}&groupBy=truck`),
    )) as unknown as {
      groups: Array<{
        key: string | null;
        income: number;
        expenses: number;
        net: number;
        miles: number;
        netPerMile: number;
      }>;
      total: { income: number; expenses: number; net: number };
    };
    // Its own load, fuel and driver; the rest belongs to no truck.
    expect(pl.groups.find((g) => g.key === truck.id)).toMatchObject({
      income: 2000,
      expenses: 500,
      net: 1500,
      miles: 400,
      netPerMile: 3.75,
    });
    expect(pl.total).toMatchObject({ income: 3025, expenses: 500, net: 2525 });
    for (const groupBy of ["none", "month", "customer", "driver"]) {
      expect(
        await ok(
          send("GET", `${A}/reports/profit-and-loss?from=${startsOn}&to=${firstEnd}&groupBy=${groupBy}`),
        ),
      ).toMatchObject({ total: { net: 2525 } });
    }
    for (const basis of ["accrual", "cash"]) {
      const bs = (await ok(
        send("GET", `${A}/reports/balance-sheet?asOf=${today}&basis=${basis}`),
      )) as unknown as { assets: Sheet; liabilities: Sheet; liabilitiesAndEquity: number };
      expect(bs.assets.total).toBe(bs.liabilitiesAndEquity);
    }
    const ar = (await accounts()).get("1100");
    const seen: Array<{ balance: number }> = [];
    let cursor = "";
    do {
      const part = (await ok(
        send(
          "GET",
          `${A}/accounts/${ar?.id}/ledger?from=${startsOn}&limit=2${cursor && `&cursor=${cursor}`}`,
        ),
      )) as unknown as {
        openingBalance: number;
        items: Array<{ balance: number }>;
        nextCursor: string | null;
      };
      expect(part.openingBalance).toBe(300);
      seen.push(...part.items);
      cursor = part.nextCursor ?? "";
    } while (cursor);
    expect(seen.at(-1)?.balance).toBe(await balance("1100", today));
  });

  it("exports each entry once per basis", async () => {
    const batch = await ok(send("POST", `${A}/exports`, { through: firstEnd }, billing), 201);
    expect(batch).toMatchObject({ number: 1, basis: "accrual" });
    await refused(send("POST", `${A}/exports`, { through: firstEnd }), 409, "accounting-state");
    const res = await send("GET", `${A}/exports/${batch.id}/csv`);
    expect(res.headers.get("content-type")).toContain("text/csv");
    const rows = (await res.text()).trim().split("\r\n");
    expect(rows[0]).toContain("journal_no,journal_date,account_number");
    const cells = rows
      .slice(1)
      .map((r) => r.match(/("([^"]|"")*"|[^,]*)(,|$)/g)?.map((x) => x.replace(/,$/, "")));
    const sum = (i: number) => cells.reduce((a, r) => a + Math.round(Number(r?.[i] || 0) * 100), 0);
    expect(sum(4)).toBeGreaterThan(0);
    expect(sum(4)).toBe(sum(5));
    expect(await ok(send("POST", `${A}/exports`, { through: firstEnd, basis: "cash" }), 201)).toMatchObject({
      number: 2,
      basis: "cash",
    });
  });

  it("keeps entries as they were written", async () => {
    const cause = async (q: ReturnType<typeof sql>) => {
      try {
        await t.db.execute(q);
      } catch (err) {
        return String((err as { cause?: Error }).cause?.message ?? err);
      }
      return "allowed";
    };
    expect(await cause(sql`update ledger_line set amount = amount + 1`)).toContain("append-only");
    expect(await cause(sql`delete from ledger_entry`)).toContain("append-only");
    expect(
      await cause(sql`insert into ledger_line (entry_id, position, account_id, amount, basis)
        select e.id, 99, a.id, 1, 'both' from ledger_entry e, ledger_account a limit 1`),
    ).toContain("only with their entry");
    expect(
      await cause(sql`with e as (insert into ledger_entry (id, number, kind, entry_on, belongs_on, memo)
        values (gen_random_uuid(), 999999, 'manual', now(), now(), 'x') returning id) select * from e`),
    ).toContain("does not balance");
  });

  it("agrees with factoring, escrow, reimbursements and balances carried forward", async () => {
    // Factored: 1000 bought at 93% advanced, 3% of it the fee, 7% held.
    const f = await ok(
      send("POST", "/v1/factors", {
        name: "Books factor",
        remitTo: { line1: "PO Box 1", city: "Dallas", state: "TX", postalCode: "75261" },
        advanceRate: 93,
        feePercent: 3,
        reservePercent: 7,
      }),
      201,
    );
    const factored = await ok(send("POST", "/v1/customers", { name: "Factored broker" }), 201);
    await ok(send("PUT", `/v1/customers/${factored.id}/factoring`, { mode: "factored", factorId: f.id }));
    const inv = await invoiceFor(1000, second(2), "linehaul", { customerId: factored.id });
    const s = await ok(
      send("POST", "/v1/factoring/schedules", { factorId: f.id, invoiceIds: [inv.id] }),
      201,
    );
    await ok(send("POST", `/v1/factoring/schedules/${s.id}/submit`, { method: "portal", reference: "1" }));
    const cash = await balance("1000", second(20));
    await ok(send("POST", `/v1/factoring/schedules/${s.id}/fund`, { fundedOn: second(3), deposit: 900 }));
    expect(await balance("1000", second(3))).toBe(cash + 900);
    expect(await balance("2400", second(3))).toBe(-930);
    expect(await balance("6100", second(3))).toBe(30);
    await agree(second(3));
    await ok(
      send("POST", "/v1/payments", {
        customerId: factored.id,
        method: "paid_to_factor",
        receivedOn: second(10),
        amount: 1000,
        applications: [{ invoiceId: inv.id, amount: 1000 }],
      }),
      201,
    );
    // The factor owes the reserve, then pays it.
    expect(await balance("2400", second(10))).toBe(70);
    await agree(second(10));
    await ok(
      send("POST", `/v1/factors/${f.id}/entries`, {
        kind: "reserve_release",
        amount: 70,
        entryOn: second(12),
        invoiceId: inv.id,
      }),
      201,
    );
    expect(await balance("2400", second(12))).toBe(0);
    expect(await balance("1000", second(20))).toBe(cash + 970);

    // An owner-operator short one period: the lease is more than the pay.
    const d = await newDriver({ classification: "owner_operator" });
    const own = await newTruck();
    await deliveredTrip(d.id, own.id, second(4), 100, 900);
    const escrow = await ok(
      send("POST", "/v1/escrow-accounts", { driverId: d.id, name: "Maintenance", targetAmount: 2500 }),
      201,
    );
    for (const [kind, amount, extra] of [
      ["truck_lease", 80, {}],
      ["escrow_deposit", 100, { escrowAccountId: escrow.id }],
    ] as const) {
      await ok(
        send("POST", "/v1/pay-deductions", { driverId: d.id, kind, amount, startsOn: second(1), ...extra }),
        201,
      );
    }
    const statement = async (from: string, to: string) => {
      const draft = await ok(
        send("POST", "/v1/settlements", { driverId: d.id, periodStart: from, periodEnd: to, payDate: to }),
        201,
      );
      return ok(send("POST", `/v1/settlements/${draft.id}/approve`));
    };
    expect(await statement(second(1), second(7))).toMatchObject({ netPay: 0, carriedOut: 30 });
    // The driver owes the fleet 30.
    expect(await balance("2200", second(7))).toBe(30);
    await agree(second(7));

    // Lumper paid by the driver for the fleet, and a toll of the driver's on the company's card.
    await deliveredTrip(d.id, own.id, second(10), 1000, 3000);
    for (const e of [
      { category: "lumper", amount: 40, paidBy: "driver", chargeTo: "fleet" },
      { category: "toll", amount: 25, paidBy: "company", chargeTo: "driver" },
    ]) {
      const made = await ok(
        send("POST", "/v1/expenses", { ...e, incurredOn: second(9), driverId: d.id, truckId: own.id }),
        201,
      );
      await ok(
        send("POST", `/v1/expenses/${made.id}/review`, {
          decision: "approve",
          waiveDocuments: { reason: "None" },
        }),
      );
    }
    expect(await balance("1200", second(9))).toBe(-15);
    expect(await balance("5120", second(9))).toBe(40);
    await agree(second(9));
    const next = await statement(second(8), second(14));
    // 500 - 30 carried - 80 - 100 + 40 - 25.
    expect(next).toMatchObject({ netPay: 305 });
    expect(await balance("1200", second(14))).toBe(0);
    expect(await balance("2200", second(14))).toBe(-305);
    expect(await balance("2300", second(14))).toBe(-100);
    expect(await balance("5310", second(14))).toBe(550);
    expect(await balance("4800", second(14))).toBe(-160);
    await agree(second(14));
    await ok(
      send("POST", `/v1/escrow-accounts/${escrow.id}/entries`, {
        kind: "interest",
        amount: 2,
        occurredOn: second(20),
      }),
      201,
    );
    await ok(send("POST", `/v1/settlements/${next.id}/payment`, { paidOn: second(16), method: "ach" }));
    expect(await balance("2200", second(20))).toBe(0);
    expect(await balance("2300", second(20))).toBe(-102);
    // On the cash basis the lumper is spent when the driver is paid back.
    expect(await balance("5120", second(15), "cash")).toBe(0);
    expect(await balance("5120", second(16), "cash")).toBe(40);
    expect(await balance("2200", second(20), "cash")).toBe(0);
    await agree(second(20));
    await agree(today);
  });

  it("follows records whose day moved while months were closed", async () => {
    const cost = async (amount: number, incurredOn: string, category: string, extra = {}) => {
      const e = await ok(
        send("POST", "/v1/expenses", {
          category,
          amount,
          incurredOn,
          paidBy: "company",
          truckId: truck.id,
          ...extra,
        }),
        201,
      );
      return approve(e);
    };
    const move = async (e: Rec, incurredOn: string) =>
      approve(await ok(send("PATCH", `/v1/expenses/${e.id}`, { incurredOn })));
    const at = async (day: string) => [await balance("1100", day), await balance("5130", day)] as const;
    const was = { first: await at(firstEnd), second: await at(secondEnd), now: await at(today) };
    const plus = (b: readonly [number, number], ar: number, parking: number) => [b[0] + ar, b[1] + parking];
    const yearTurned = today.slice(0, 4) !== second(1).slice(0, 4);

    // Out of a closed month into an open day: once, after reopening too.
    const inv = await invoiceFor(1000, second(10));
    const parked = await cost(100, second(10), "parking");
    await ok(send("POST", `${A}/close`, {}), 201);
    await ok(send("PATCH", `/v1/invoices/${inv.id}`, { invoicedOn: today, dueOn: monthsAgo(-2, 1) }));
    await move(parked, today);
    expect((await at(today))[0]).toBe(was.now[0] + 1000);
    await ok(send("POST", `${A}/reopen`, { reason: "Moved" }));
    expect(await at(secondEnd)).toEqual(was.second);
    expect(await at(today)).toEqual(plus(was.now, 1000, 100));
    await agree(today);
    await ok(send("POST", `/v1/invoices/${inv.id}/void`, { reason: "Test" }));
    await ok(send("POST", `/v1/expenses/${parked.id}/void`, { reason: "Test" }));

    // Between two closed days, neither of them open.
    const toll = await cost(11, second(12), "parking");
    await ok(send("POST", `${A}/close`, {}), 201);
    await move(toll, first(12));
    await ok(send("POST", `${A}/reopen`, { reason: "One" }));
    await ok(send("POST", `${A}/reopen`, { reason: "Both" }));
    expect((await at(firstEnd))[1]).toBe(was.first[1] + 11);
    if (first(1).slice(0, 4) === second(1).slice(0, 4)) {
      expect((await at(secondEnd))[1]).toBe(was.second[1] + 11);
    }
    await ok(send("POST", `/v1/expenses/${toll.id}/void`, { reason: "Test" }));
    expect(await at(firstEnd)).toEqual(was.first);
    if (!yearTurned) expect(await at(today)).toEqual(was.now);
    const twice = await t.db.execute(sql`
      select source_id, movement from ledger_entry e where kind = 'posted'
        and not exists (select 1 from ledger_entry r where r.reverses_id = e.id
          and not exists (select 1 from ledger_entry rr where rr.reverses_id = r.id))
      group by source_id, movement having count(*) > 1`);
    expect(twice.rows).toEqual([]);
  });

  it("agrees when money is applied before the day of what it pays", async () => {
    const pay = await ok(
      send("POST", "/v1/payments", {
        customerId,
        amount: 70,
        receivedOn: second(4),
        method: "check",
        reference: "early",
        applications: [],
      }),
      201,
    );
    const inv = await invoiceFor(70, second(3));
    const apply = (invoiceId: string) =>
      ok(
        send("POST", `/v1/payments/${pay.id}/applications`, {
          applications: [{ invoiceId, amount: 70, appliedOn: second(4) }],
        }),
      );
    const [application] = (await apply(inv.id)).applications as Rec[];
    // Taken off it today and put against another as of then: as of a day
    // between, the payment paid both.
    await ok(
      send("POST", `/v1/payments/${pay.id}/applications/${application?.id}/reverse`, { reason: "Wrong one" }),
    );
    const right = await invoiceFor(70, second(3));
    await apply(right.id);
    expect((await agree(second(20))).get("customer_credit")?.records).toBeLessThan(
      (await agree(today)).get("customer_credit")?.records as number,
    );
    await ok(send("PATCH", `/v1/invoices/${right.id}`, { invoicedOn: today, dueOn: monthsAgo(-2, 1) }));
    await agree(second(20));
    // An advance dated after the statement that counts it.
    const d = await newDriver();
    const own = await newTruck();
    await deliveredTrip(d.id, own.id, second(4), 400, 900);
    const draft = await ok(
      send("POST", "/v1/settlements", {
        driverId: d.id,
        periodStart: second(1),
        periodEnd: second(7),
        payDate: second(12),
      }),
      201,
    );
    await ok(
      send("POST", "/v1/pay-adjustments", {
        driverId: d.id,
        kind: "advance",
        amount: 50,
        note: "Cash",
        occurredOn: second(9),
        settlementId: draft.id,
      }),
      201,
    );
    await ok(send("POST", `/v1/settlements/${draft.id}/approve`));
    await agree(second(8));
    await agree(second(9));
    // Paid by a driver nobody named: owed, but on no statement to come.
    const nobody = await ok(
      send("POST", "/v1/expenses", {
        category: "scale",
        amount: 33,
        incurredOn: second(5),
        paidBy: "driver",
        chargeTo: "fleet",
      }),
      201,
    );
    const owed = await balance("2050", second(20));
    await ok(
      send("POST", `/v1/expenses/${nobody.id}/review`, {
        decision: "approve",
        waiveDocuments: { reason: "None" },
      }),
    );
    expect(await balance("2050", second(20))).toBe(owed - 33);
    await agree(second(20));
  });

  it("refuses a cursor out of range", async () => {
    const forged = Buffer.from(JSON.stringify({ n: 3e9 })).toString("base64url");
    expect((await send("GET", `${A}/entries?cursor=${forged}`)).status).toBe(400);
  });

  it("sets a record it cannot post aside, posts the rest, and refuses to close on it", async () => {
    await t.db.execute(sql`delete from posting_rule where key = 'expense.wash'`);
    const make = async (category: string) => {
      const e = await ok(
        send("POST", "/v1/expenses", {
          category,
          amount: 12,
          incurredOn: second(6),
          paidBy: "company",
          truckId: truck.id,
        }),
        201,
      );
      await approve(e);
      return e;
    };
    const bad = await make("wash");
    await make("parking");
    expect(await balance("5130", secondEnd)).toBe(12);
    const books = await ok(send("GET", `${A}/books`));
    expect(books.posting).toMatchObject({
      waiting: 0,
      failures: [{ source: { kind: "expense", id: bad.id } }],
    });
    await refused(send("POST", `${A}/close`, {}), 409, "accounting-state");
    const supplies = (await accounts()).get("5220");
    await ok(send("PUT", `${A}/rules/expense.wash`, { accountId: supplies?.id }));
    expect((await ok(send("GET", `${A}/books`))).posting).toMatchObject({ waiting: 0, failed: 0 });
    await ok(send("POST", `${A}/close`, {}), 201);
    await agree(secondEnd);
    await agree(today);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/accounting/entries");
  await expectPages(t.app, owner, "/v1/accounting/exports", 1);
});
