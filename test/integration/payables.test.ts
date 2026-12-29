import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Payables (decisions AP1 to AP4, docs/STATE_MACHINES.md section 49). The tests
// run in order, over one set of books.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Check = { rule: string; records: number; ledger: number; difference: number; postedLater: number };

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

async function _invoiceFor(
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

describe("vendors and their bills", () => {
  let shop: Rec;
  let truck: Rec;
  let driver: Rec;
  let repair: Rec;
  let first1: Rec;
  let payment: Rec;
  const P = `${A}/bill-payments`;
  const aging = async (query = "") =>
    (await ok(send("GET", `${A}/payables/aging?${query}`))) as unknown as {
      vendors: Array<{ vendorId: string; total: number; buckets: Record<string, number>; bills?: Rec[] }>;
      totals: Record<string, number>;
    };
  const expenseOf = async (amount: number, on: string, extra: Record<string, unknown> = {}) =>
    approve(
      await ok(
        send("POST", "/v1/expenses", {
          category: "repair",
          amount,
          incurredOn: on,
          paidBy: "company",
          vendor: "Joe's Truck Shop",
          truckId: truck.id,
          ...extra,
        }),
        201,
      ),
    );

  it("needs the books open, and accounting scopes", async () => {
    await refused(send("POST", `${A}/vendors`, { name: "Too early" }), 409, "books-not-open");
    await refused(send("GET", `${A}/payables/aging`), 409, "books-not-open");
    await ok(send("POST", `${A}/books`, { startsOn }), 201);
    await refused(send("GET", `${A}/vendors`, undefined, dispatcher), 403, "insufficient_scope");
    truck = await newTruck();
    driver = await newDriver({ classification: "owner_operator" });
  });

  it("keeps vendors, one of each name", async () => {
    const chart = await accounts();
    shop = await ok(
      send(
        "POST",
        `${A}/vendors`,
        {
          name: "Joe's Truck Shop",
          termsDays: 10,
          defaultAccountId: chart.get("5210")?.id,
          form1099: "nonemployee_compensation",
        },
        billing,
      ),
      201,
    );
    expect(shop).toMatchObject({ termsDays: 10, archived: false });
    await refused(send("POST", `${A}/vendors`, { name: "joe's truck shop" }), 409, "accounting-state");
    await refused(
      send("POST", `${A}/vendors`, { name: "X", defaultAccountId: chart.get("1100")?.id }),
      409,
      "accounting-state",
    );
    const other = await ok(send("POST", `${A}/vendors`, { name: "Aardvark Tires" }), 201);
    const one = (await ok(send("GET", `${A}/vendors?limit=1`))) as unknown as {
      items: Rec[];
      nextCursor: string;
    };
    expect(one.items.map((v) => v.id)).toEqual([other.id]);
    const two = (await ok(send("GET", `${A}/vendors?limit=1&cursor=${one.nextCursor}`))) as unknown as {
      items: Rec[];
      nextCursor: string | null;
    };
    expect(two.items.map((v) => v.id)).toEqual([shop.id]);
    expect(two.nextCursor).toBeNull();
    await ok(send("PATCH", `${A}/vendors/${other.id}`, { archived: true, notes: null }));
    expect(((await ok(send("GET", `${A}/vendors`))) as unknown as { items: Rec[] }).items).toHaveLength(1);
  });

  it("enters a bill once, and counts an expense on it once", async () => {
    repair = await expenseOf(300, first(3));
    expect(await balance("5200", first(10))).toBe(300);
    expect(await balance("2050", first(10))).toBe(-300);
    const waiting = (await ok(send("GET", `${A}/payables/expenses?vendor=joe`))) as unknown as {
      items: Rec[];
    };
    expect(waiting.items).toMatchObject([{ id: repair.id, amount: 300 }]);
    first1 = await ok(
      send("POST", `${A}/bills`, {
        vendorId: shop.id,
        billNumber: "J-100",
        billedOn: first(5),
        lines: [
          { expenseId: repair.id },
          { amount: 100, truckId: truck.id },
          { amount: -40, description: "Core" },
        ],
      }),
      201,
    );
    expect(first1).toMatchObject({
      total: 360,
      balance: 360,
      status: "open",
      dueOn: first(15),
      lines: [
        { accountId: null, expense: { id: repair.id, amount: 300 }, truckId: truck.id },
        { amount: 100 },
        { amount: -40 },
      ],
    });
    // The repair is not counted again: what was unpaid purchases is owed to the shop.
    expect(await balance("5200", first(10))).toBe(300);
    expect(await balance("5210", first(10))).toBe(60);
    expect(await balance("2050", first(10))).toBe(0);
    expect(await balance("2000", first(10))).toBe(-360);
    expect(await balance("5210", first(10), "cash")).toBe(0);
    expect((await agree(first(10))).get("ap")).toMatchObject({ records: 360, ledger: 360 });
    const again = { vendorId: shop.id, billedOn: first(6), lines: [{ amount: 5 }] };
    await refused(send("POST", `${A}/bills`, { ...again, billNumber: "j-100" }), 409, "accounting-state");
    await refused(
      send("POST", `${A}/bills`, { ...again, billNumber: "J-101", lines: [{ expenseId: repair.id }] }),
      409,
      "accounting-state",
    );
    await refused(
      send("POST", `${A}/bills`, { ...again, billNumber: "J-101", lines: [{ amount: -5 }] }),
      409,
      "accounting-state",
    );
    const own = await ok(
      send("POST", "/v1/expenses", {
        category: "scale",
        amount: 9,
        incurredOn: first(3),
        paidBy: "driver",
        driverId: driver.id,
      }),
      201,
    );
    await refused(
      send("POST", `${A}/bills`, { ...again, billNumber: "J-101", lines: [{ expenseId: own.id }] }),
      422,
      "link-unavailable",
    );
    await refused(
      send("POST", `${A}/bills`, {
        ...again,
        billNumber: "J-101",
        lines: [{ amount: 1, accountId: (await accounts()).get("2000")?.id }],
      }),
      409,
      "accounting-state",
    );
    expect(
      ((await ok(send("GET", `${A}/payables/expenses`))) as unknown as { items: Rec[] }).items,
    ).toHaveLength(0);
  });

  it("pays part of a bill, and the rest with a credit", async () => {
    payment = await ok(
      send("POST", P, {
        vendorId: shop.id,
        paidOn: first(20),
        method: "check",
        reference: "501",
        applications: [{ billId: first1.id, amount: 180 }],
      }),
      201,
    );
    expect(payment).toMatchObject({ amount: 180, applications: [{ billNumber: "J-100", amount: 180 }] });
    expect(await balance("2000", first(20))).toBe(-180);
    expect(await balance("1000", first(20))).toBe(-180);
    // Cash basis: half of each line. The repair was counted when it was done.
    expect(await balance("5210", first(20), "cash")).toBe(30);
    expect(await balance("2050", first(20), "cash")).toBe(-150);
    expect(await balance("5200", first(20), "cash")).toBe(300);
    await agree(first(20));
    expect(await ok(send("GET", `${A}/bills/${first1.id}`))).toMatchObject({
      status: "partial",
      balance: 180,
    });
    await refused(
      send("POST", P, {
        vendorId: shop.id,
        paidOn: first(21),
        method: "ach",
        applications: [{ billId: first1.id, amount: 180.01 }],
      }),
      409,
      "accounting-state",
    );
    await refused(
      send("PATCH", `${A}/bills/${first1.id}`, { lines: [{ amount: 1 }] }),
      409,
      "accounting-state",
    );
    await refused(send("POST", `${A}/bills/${first1.id}/void`, { reason: "x" }), 409, "accounting-state");
    const credit = {
      vendorId: shop.id,
      paidOn: first(22),
      method: "vendor_credit",
      applications: [{ billId: first1.id }],
    };
    await refused(send("POST", P, credit), 422, "link-unavailable");
    await ok(send("POST", P, { ...credit, accountId: (await accounts()).get("5210")?.id }), 201);
    expect(await ok(send("GET", `${A}/bills/${first1.id}`))).toMatchObject({ status: "paid", balance: 0 });
    expect(await balance("2000", first(22))).toBe(0);
    expect(await balance("1000", first(22))).toBe(-180);
    for (const basis of ["accrual", "cash"]) {
      // 300 repaired and 60 of parts, less the 180 credited.
      expect(await balance("5210", first(22), basis)).toBe(-120);
      expect(await balance("2050", first(22), basis)).toBe(0);
    }
    await agree(first(22));
  });

  it("ages what is owed as of any day", async () => {
    const late = await ok(
      send("POST", `${A}/bills`, {
        vendorId: shop.id,
        billNumber: "J-200",
        billedOn: first(8),
        dueOn: first(10),
        lines: [{ amount: 50 }],
      }),
      201,
    );
    const then = await aging(`asOf=${first(14)}&detail=true`);
    expect(then.vendors).toMatchObject([
      { vendorId: shop.id, total: 410, buckets: { current: 360, days1to30: 50 } },
    ]);
    expect(then.vendors[0]?.bills).toHaveLength(2);
    expect((await aging(`asOf=${first(21)}`)).totals).toMatchObject({ total: 230, days1to30: 230 });
    expect((await aging(`asOf=${first(25)}`)).totals.total).toBe(50);
    expect(await balance("2000", first(25))).toBe(-50);
    const due = (await ok(send("GET", `${A}/bills?dueBy=${today}`))) as unknown as { items: Rec[] };
    expect(due.items.map((b) => b.id)).toEqual([late.id]);
    for (const [status, count] of [
      ["open", 1],
      ["partial", 0],
      ["paid", 1],
      ["void", 0],
    ]) {
      const got = (await ok(send("GET", `${A}/bills?status=${status}`))) as unknown as { items: Rec[] };
      expect(got.items, String(status)).toHaveLength(Number(count));
    }
    // Changed and void, the books follow.
    await ok(
      send("PATCH", `${A}/bills/${late.id}`, { lines: [{ amount: 30 }, { amount: 30 }], memo: "Two" }),
    );
    expect(await balance("2000", first(25))).toBe(-60);
    await ok(send("PATCH", `${A}/bills/${late.id}`, { lines: [{ amount: 60, truckId: truck.id }] }));
    const [entry] = await entriesOf(`sourceId=${late.id}&kind=posted`);
    expect(entry?.lines).toMatchObject([{ debit: 60, truckId: truck.id, vendorId: shop.id }, { credit: 60 }]);
    await ok(send("POST", `${A}/bills/${late.id}/void`, { reason: "Not ours" }));
    expect(await balance("2000", today)).toBe(0);
    expect(await balance("2000", first(25))).toBe(-60);
    await agree(first(25));
    await agree(today);
    // Its number is free again.
    await ok(
      send("POST", `${A}/bills`, {
        vendorId: shop.id,
        billNumber: "J-200",
        billedOn: second(8),
        lines: [{ amount: 5 }],
      }),
      201,
    );
  });

  it("voids a payment, and what it paid is owed again", async () => {
    const void1 = await ok(send("POST", `${P}/${payment.id}/void`, { reason: "Bounced" }));
    expect(void1).toMatchObject({ voided: { reason: "Bounced" } });
    await refused(send("POST", `${P}/${payment.id}/void`, { reason: "Again" }), 409, "accounting-state");
    expect(await ok(send("GET", `${A}/bills/${first1.id}`))).toMatchObject({
      status: "partial",
      balance: 180,
    });
    expect(await balance("1000", today)).toBe(0);
    expect(await balance("1000", first(25))).toBe(-180);
    expect(await balance("2050", today, "cash")).toBe(-150);
    await agree(today);
    await agree(first(25));
  });

  it("fixes an expense while a bill counts it, and a bill once it was paid", async () => {
    await refused(
      send("POST", `/v1/expenses/${repair.id}/void`, { reason: "Oops" }),
      409,
      "accounting-state",
    );
    await refused(send("PATCH", `/v1/expenses/${repair.id}`, { amount: 299 }), 409, "accounting-state");
    await ok(send("PATCH", `/v1/expenses/${repair.id}`, { notes: "Brakes" }));
    const judge = (body: Record<string, unknown>) =>
      ok(send("POST", `/v1/expenses/${repair.id}/review`, body));
    await judge({ decision: "reject", note: "Check it", waiveDocuments: { reason: "On the bill" } });
    await refused(send("POST", `/v1/expenses/${repair.id}/resubmit`), 409, "accounting-state");
    await judge({ decision: "approve" });
    const other = await ok(
      send("POST", `${A}/vendors`, {
        name: "Tire Place",
        defaultAccountId: (await accounts()).get("5210")?.id,
      }),
      201,
    );
    const lines = [{ amount: 100 }, { amount: 100 }, { amount: 100 }];
    const b = await ok(
      send("POST", `${A}/bills`, { vendorId: other.id, billNumber: "S-3", billedOn: second(9), lines }),
      201,
    );
    const pay = (amount: number, paidOn = second(9)) =>
      send("POST", P, {
        vendorId: other.id,
        paidOn,
        method: "ach",
        applications: [{ billId: b.id, amount }],
      });
    await refused(pay(100, second(8)), 409, "accounting-state");
    expect((await pay(0.001)).status).toBe(400);
    const was = await balance("5210", today, "cash");
    const chart = await accounts();
    await ok(
      send("PATCH", `${A}/bills/${b.id}`, {
        lines: ["5110", "5130", "5220"].map((x) => ({ amount: 100, accountId: chart.get(x)?.id })),
      }),
    );
    await ok(pay(100), 201);
    const wrong = await ok(pay(100), 201);
    await ok(send("POST", `${P}/${wrong.id}/void`, { reason: "Twice" }));
    await ok(pay(200), 201);
    // Paid in full, each line to the cent, whatever was void between.
    for (const x of ["5110", "5130", "5220"]) expect(await balance(x, today, "cash")).toBe(100);
    expect(await balance("5210", today, "cash")).toBe(was);
    await refused(send("PATCH", `${A}/bills/${b.id}`, { lines }), 409, "accounting-state");
    await refused(
      send("PATCH", `${A}/bills/${b.id}`, { billedOn: second(10), dueOn: second(20) }),
      409,
      "accounting-state",
    );
    expect((await send("GET", `${A}/vendors?q=%00`)).status).toBe(400);
  });

  it("nets an expense and its bill on either side of a new rule or the first day", async () => {
    const old = await balance("2050", today);
    const e = await expenseOf(40, first(28));
    const other = await ok(
      send("POST", `${A}/accounts`, { number: "2060", name: "Cards", type: "liability" }),
      201,
    );
    await ok(send("PUT", `${A}/rules/company_paid`, { accountId: other.id, from: second(1) }));
    const enter = (expenseId: string, billNumber: string, billedOn: string) =>
      ok(
        send("POST", `${A}/bills`, { vendorId: shop.id, billNumber, billedOn, lines: [{ expenseId }] }),
        201,
      );
    await enter(e.id, "R-1", second(2));
    expect(await balance("2050", today)).toBe(old);
    const early = await expenseOf(300, first(2));
    const b = await enter(early.id, "R-2", opening);
    expect(await balance("2050", first(2))).toBe(0);
    expect(await balance("2000", first(1))).toBe(-300);
    expect(await balance("3900", first(2))).toBe(0);
    expect(await balance("2050", today)).toBe(old);
    await agree(first(2));
    await ok(send("POST", `${A}/bills/${b.id}/void`, { reason: "Test" }));
    await ok(send("POST", `/v1/expenses/${early.id}/void`, { reason: "Test" }));
    await ok(
      send("PUT", `${A}/rules/company_paid`, {
        accountId: (await accounts()).get("2050")?.id,
        from: second(1),
      }),
    );
    expect(await balance("2060", today)).toBe(0);
  });

  it("frees a voided bill's expense for another", async () => {
    const e = await expenseOf(70, second(3));
    const enter = (billNumber: string) =>
      ok(
        send("POST", `${A}/bills`, {
          vendorId: shop.id,
          billNumber,
          billedOn: second(4),
          lines: [{ expenseId: e.id }],
        }),
        201,
      );
    const wrong = await enter("K-1");
    await ok(send("POST", `${A}/bills/${wrong.id}/void`, { reason: "Typo" }));
    await enter("K-2");
    await agree(today);
  });

  it("totals a year's payments for Form 1099", async () => {
    const year = Number(first(1).slice(0, 4));
    const big = await ok(
      send("POST", `${A}/bills`, {
        vendorId: shop.id,
        billNumber: "Y-1",
        billedOn: first(2),
        lines: [{ amount: 2600 }],
      }),
      201,
    );
    for (const [method, amount] of [
      ["ach", 1999],
      ["card", 600],
    ] as const) {
      await ok(
        send("POST", P, {
          vendorId: shop.id,
          paidOn: first(4),
          method,
          applications: [{ billId: big.id, amount }],
        }),
        201,
      );
    }
    await expenseOf(44, first(9));
    await deliveredTrip(driver.id, truck.id, first(6), 5000, 9000);
    await ok(
      send("POST", "/v1/pay-adjustments", {
        driverId: driver.id,
        kind: "chargeback",
        amount: 100,
        note: "Damage",
        waiveDocuments: "None",
        occurredOn: first(6),
      }),
      201,
    );
    const s = await ok(
      send("POST", "/v1/settlements", {
        driverId: driver.id,
        periodStart: first(1),
        periodEnd: first(7),
        payDate: first(8),
      }),
      201,
    );
    await ok(send("POST", `/v1/settlements/${s.id}/approve`));
    const totals = async () =>
      (await ok(send("GET", `${A}/reports/1099?year=${year}`))) as unknown as {
        threshold: number;
        payees: Rec[];
      };
    expect((await totals()).payees.map((p) => p.kind)).toEqual(["vendor"]);
    await ok(send("POST", `/v1/settlements/${s.id}/payment`, { paidOn: first(8), method: "ach" }));
    const got = await totals();
    expect(got.payees).toMatchObject([
      { kind: "driver", id: driver.id, paid: 2500, reportable: true },
      {
        kind: "vendor",
        id: shop.id,
        paid: 1999,
        paidByCard: 600,
        notOnBills: 44,
        reportable: 1999 >= got.threshold,
      },
    ]);
    // What they were when it was posted stands.
    await ok(send("PATCH", `/v1/drivers/${driver.id}`, { classification: "company" }));
    expect((await totals()).payees).toHaveLength(2);
    expect(await ok(send("GET", `${A}/reports/1099?year=2025`))).toMatchObject({
      threshold: 600,
      thresholdFinal: true,
      payees: [],
    });
    expect(await ok(send("GET", `${A}/reports/1099?year=2026`))).toMatchObject({ threshold: 2000 });
    expect(await ok(send("GET", `${A}/reports/1099?year=2027`))).toMatchObject({ thresholdFinal: false });
  });

  it("keeps a closed month as it was, and opens with what was owed before", async () => {
    await ok(send("POST", `${A}/close`, {}), 201);
    const was = await balance("2000", firstEnd);
    const late = await ok(
      send("POST", `${A}/bills`, {
        vendorId: shop.id,
        billNumber: "L-1",
        billedOn: first(27),
        lines: [{ amount: 12 }],
      }),
      201,
    );
    expect(await balance("2000", firstEnd)).toBe(was);
    expect((await entriesOf(`sourceId=${late.id}`))[0]).toMatchObject({ entryOn: second(1) });
    await agree(firstEnd);
    await ok(send("POST", `${A}/reopen`, { reason: "Late bill" }));
    expect(await balance("2000", firstEnd)).toBe(was - 12);
    await ok(
      send("POST", `${A}/bills`, {
        vendorId: shop.id,
        billNumber: "OLD",
        billedOn: before,
        lines: [{ amount: 80 }],
      }),
      201,
    );
    // With the 300 of the bill that was voided later.
    expect(await balance("2000", opening)).toBe(-380);
    expect(await balance("3900", opening)).toBe(80);
    expect(await balance("5210", opening)).toBe(0);
    await agree(startsOn);
    await agree(today);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/accounting/vendors");
  await expectPages(t.app, owner, "/v1/accounting/bills");
  await expectPages(t.app, owner, "/v1/accounting/bills?status=paid", 0);
  await expectPages(t.app, owner, "/v1/accounting/bills?dueBy=2099-01-01", 0);
  await expectPages(t.app, owner, "/v1/accounting/payables/expenses", 1);
  await expectPages(t.app, owner, "/v1/accounting/bill-payments");
});
