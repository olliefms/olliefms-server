import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { markStatements } from "../../src/accounting/post.js";
import { recordStatement, voidStatement } from "../../src/carrierStatements/store.js";
import type { SignedIn } from "../../src/core/auth/principal.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Statements a carrier sends (docs/design/carrier-statements.md). In order,
// over one company leased to one carrier, with its books open.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Check = { code: string; blocks: boolean; lineId: string | null; loadId: string | null; amount: number };
type Line = Rec & { expenses: Array<{ expenseId: string; amount: number; made: boolean }> };
type Statement = Rec & {
  lines: Line[];
  loads: Rec[];
  checks: Check[];
  effects: Record<string, number>;
  paymentId: string;
};

let t: TestApp;
let owner: H;
let billing: H;
let dispatcher: H;
let carrier: string;
let truckId: string;
let driverId: string;
let pickup: string;
let delivery: string;

const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
const ago = (days: number) =>
  new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
const startsOn = `${ago(75).slice(0, 7)}-01`;
const week1 = ago(28);
const week2 = ago(21);
const week3 = ago(14);
const S = "/v1/carrier-statements";
const A = "/v1/accounting";

function send(method: string, path: string, body?: unknown, who: H = owner) {
  return t.app.request(path, {
    method,
    headers: { ...who, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function ok<T = Rec>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as T;
}
async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  const body = (await r.json()) as { type: string; checks?: Check[] };
  expect(body.type).toBe(`${PROBLEM}${slug}`);
  return body;
}

// A load hauled and delivered, by the carrier's freight bill number.
async function haul(freightBill: string, amount: number, on: string, invoiced = true) {
  const load = await ok(
    send("POST", "/v1/loads", {
      customerId: carrier,
      customerRef: freightBill,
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
      loadedMiles: 100,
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
  const invoice = invoiced
    ? await ok(send("POST", "/v1/invoices", { loadId: load.id, invoicedOn: on }), 201)
    : null;
  return { loadId: load.id, invoiceId: invoice?.id ?? "" };
}
const spent = async (category: string, amount: number, on: string) => {
  const e = await ok(
    send("POST", "/v1/expenses", { category, amount, incurredOn: on, paidBy: "company", truckId }),
    201,
  );
  return e.status === "submitted"
    ? ok(send("POST", `/v1/expenses/${e.id}/review`, { decision: "approve" }))
    : e;
};
const balances = async (asOf = today, basis = "accrual") => {
  const tb = await ok<{
    accounts: Array<{ number: string; debit: number; credit: number }>;
    totals: { debit: number; credit: number };
  }>(send("GET", `${A}/reports/trial-balance?asOf=${asOf}&basis=${basis}`));
  expect(tb.totals.debit).toBe(tb.totals.credit);
  return Object.fromEntries(
    tb.accounts.map((a) => [a.number, Math.round((a.debit - a.credit) * 100) / 100]),
  ) as Record<string, number>;
};
async function agree() {
  for (const day of [week1, week2, week3, today]) {
    const { items } = await ok<{ items: Array<{ rule: string; difference: number }> }>(
      send("GET", `${A}/checks?asOf=${day}`),
    );
    expect(items).toHaveLength(9);
    for (const c of items) expect(c, `${c.rule} on ${day}`).toMatchObject({ difference: 0 });
  }
}
const codes = (s: Statement) => s.checks.map((c) => c.code).sort();
const enter = (body: Record<string, unknown>, who = billing) =>
  ok<Statement>(send("POST", S, { customerId: carrier, truckId, ...body }, who), 201);
const record = (id: string) => ok<Statement>(send("POST", `${S}/${id}/record`, undefined, billing));
const line = (s: Statement, description: string) =>
  s.lines.find((l) => l.description === description) as Line;
const invoiceOf = (id: string) => ok(send("GET", `/v1/invoices/${id}`));

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "cs-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "cs-billing", password: PASSWORD, roles: ["billing"] });
  await createUser(t, { username: "cs-dispatch", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "cs-owner")).headers;
  billing = (await accessTokenFor(t, "cs-billing")).headers;
  dispatcher = (await accessTokenFor(t, "cs-dispatch")).headers;
  carrier = (await ok(send("POST", "/v1/customers", { name: "Big Carrier" }), 201)).id;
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
  const terminalId = (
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
  truckId = (await ok(send("POST", "/v1/trucks", { unitNumber: "101" }), 201)).id;
  driverId = (await ok(send("POST", "/v1/drivers", { name: "Owner Driver", terminalId }), 201)).id;
  await ok(send("POST", `${A}/books`, { startsOn }), 201);
});
afterAll(async () => {
  await t?.stop();
});

describe("a carrier's weekly statement", () => {
  let whole: Awaited<ReturnType<typeof haul>>;
  let short: Awaited<ReturnType<typeof haul>>;
  let settled: Awaited<ReturnType<typeof haul>>;
  let bare: Awaited<ReturnType<typeof haul>>;
  let fuel: Rec;
  let first: Statement;
  let before: Record<string, number>;

  it("is entered as a draft that finds its loads and guesses its categories", async () => {
    whole = await haul("FB-1001", 1000, ago(33));
    short = await haul("FB-1002", 800, ago(32));
    settled = await haul("FB-1003", 600, ago(31));
    bare = await haul("FB-1004", 500, ago(30), false);
    fuel = await spent("fuel", 300, ago(31));
    before = await balances();

    first = await enter({
      statementNumber: "W1",
      periodEnd: week1,
      netPay: 2110,
      lines: [
        { description: "Linehaul", freightBill: "fb1001", amount: 1000, gross: 1500, percent: 66.667 },
        { description: "Linehaul", freightBill: "FB 1002", amount: 750 },
        { description: "Linehaul", freightBill: "FB-1003", amount: 590 },
        { description: "Freight", freightBill: "1004", amount: 0.01 },
        { description: "Linehaul", freightBill: "FB-1004", amount: 499.99 },
        { description: "Safety award", amount: 100 },
        { description: "Bobtail insurance", amount: -50, occurredOn: ago(29) },
        { description: "Fuel card", amount: -320, expenseIds: [fuel.id] },
        { description: "Escrow", amount: -100, originalBalance: 1000, remainingBalance: 900 },
        { description: "Trailer loan", amount: -200 },
        { description: "Cash advance", amount: -150 },
        { description: "Fuel discount", amount: 20, kind: "deduction" },
        { description: "Misc", amount: -30 },
      ],
      loads: [{ loadId: settled.loadId, treatment: "settle", reason: "accessorial_denied" }],
    });
    expect(first.status).toBe("draft");
    const by = Object.fromEntries(first.lines.map((l) => [l.description, l.category]));
    expect(by).toEqual({
      Linehaul: "linehaul",
      Freight: "linehaul",
      "Safety award": null,
      "Bobtail insurance": "insurance",
      "Fuel card": "fuel",
      Escrow: "escrow",
      "Trailer loan": "loan",
      "Cash advance": "advance",
      "Fuel discount": "fuel",
      Misc: null,
    });
    expect(first.lines.filter((l) => l.loadId)).toHaveLength(4);
    expect(codes(first)).toEqual([
      "category_missing",
      "category_missing",
      "load_not_found",
      "not_invoiced",
      "paid_short",
      "paid_short",
      "paid_short",
    ]);
    // Nothing came of it.
    expect(await balances()).toEqual(before);
  });

  it("is not recorded until what blocks it is put right", async () => {
    const no = await refused(
      send("POST", `${S}/${first.id}/record`, undefined, billing),
      409,
      "carrier-statement-blocked",
    );
    expect(no.checks?.every((c) => c.blocks)).toBe(true);
    const lines = first.lines
      .filter((l) => l.description !== "Freight")
      .map(
        ({
          description,
          amount,
          freightBill,
          occurredOn,
          kind,
          remainingBalance,
          originalBalance,
          expenses,
        }) => ({
          description,
          amount: amount === 499.99 ? 500 : amount,
          freightBill,
          occurredOn,
          kind,
          remainingBalance,
          originalBalance,
          expenseIds: expenses.map((e) => e.expenseId),
          ...(description === "Safety award" ? { category: "other" } : {}),
          ...(description === "Misc" ? { category: "supplies" } : {}),
        }),
      );
    const off = await ok<Statement>(send("PATCH", `${S}/${first.id}`, { lines, netPay: 2111 }, billing));
    expect(off.checks.find((c) => c.code === "does_not_add_up")).toMatchObject({ amount: -1, blocks: true });
    first = await ok<Statement>(send("PATCH", `${S}/${first.id}`, { netPay: 2110 }, billing));
    expect(first.checks.filter((c) => c.blocks)).toEqual([]);
    expect(first.effects).toEqual({
      applied: 2340,
      onAccount: 500,
      shortPaid: 10,
      otherIncome: 100,
      counted: 0,
      expensesNamed: 300,
      expensesMade: 100,
      costsRefunded: 20,
      escrow: 100,
      advances: 150,
      loans: 200,
    });
  });

  it("pays invoices, leaves credit, and enters the costs when it is recorded", async () => {
    const said = first.effects;
    first = await record(first.id);
    expect(first).toMatchObject({ status: "recorded", effects: said });
    expect(await invoiceOf(whole.invoiceId)).toMatchObject({ status: "paid" });
    expect(await invoiceOf(short.invoiceId)).toMatchObject({ status: "partial", balance: 50 });
    expect(await invoiceOf(settled.invoiceId)).toMatchObject({ status: "paid" });
    const payment = await ok(send("GET", `/v1/payments/${first.paymentId}`));
    expect(payment).toMatchObject({
      amount: 2840,
      unapplied: 500,
      reference: "W1",
      receivedOn: week1,
      carrierStatementId: first.id,
      adjustments: [{ kind: "short_pay", reason: "accessorial_denied", amount: 10 }],
    });
    // The fuel entered before covers 300 of the card's 320.
    expect(line(first, "Fuel card").expenses).toEqual([
      { expenseId: fuel.id, amount: 300, made: false },
      { expenseId: expect.any(String), amount: 20, made: true },
    ]);
    const insured = await ok(
      send("GET", `/v1/expenses/${line(first, "Bobtail insurance").expenses[0]?.expenseId}`),
    );
    expect(insured).toMatchObject({
      status: "approved",
      category: "insurance",
      amount: 50,
      incurredOn: ago(29),
      truckId,
      vendor: "Big Carrier",
    });
  });

  it("puts it in the books: owed by the carrier until it pays", async () => {
    const owed = await balances();
    expect(owed["1240"]).toBe(2110);
    expect(owed["1250"]).toBe(100);
    expect(owed["2510"]).toBe(200);
    expect(owed["2100"]).toBe(-500);
    expect(owed["1000"] ?? 0).toBe(before["1000"] ?? 0);
    await agree();
    first = await ok<Statement>(
      send("PATCH", `${S}/${first.id}`, { paidOn: ago(25), paymentReference: "ACH 77" }, billing),
    );
    const paid = await balances();
    expect(paid["1240"] ?? 0).toBe(0);
    expect(paid["1000"]).toBe((before["1000"] ?? 0) + 2110);
    // Fuel once: 300 entered, 20 more on the statement, 20 given back.
    expect(paid["5000"]).toBe(300);
    await balances(today, "cash");
    await agree();
  });

  it("keeps what it counted from changing or being counted again", async () => {
    await refused(send("PATCH", `${S}/${first.id}`, { netPay: 1 }, billing), 409, "carrier-statement-state");
    await refused(send("DELETE", `${S}/${first.id}`, undefined, billing), 409, "carrier-statement-state");
    await refused(
      send("POST", `/v1/payments/${first.paymentId}/void`, { reason: "x" }, billing),
      409,
      "payment-on-statement",
    );
    await refused(send("POST", `/v1/expenses/${fuel.id}/void`, { reason: "x" }), 409, "accounting-state");
    await refused(send("PATCH", `/v1/expenses/${fuel.id}`, { amount: 5 }), 409, "accounting-state");
    const vendor = await ok(send("POST", `${A}/vendors`, { name: "Card company" }), 201);
    await refused(
      send("POST", `${A}/bills`, {
        vendorId: vendor.id,
        billNumber: "B1",
        billedOn: week1,
        lines: [{ expenseId: fuel.id }],
      }),
      409,
      "accounting-state",
    );
    const waiting = await ok<{ items: Rec[] }>(send("GET", `${A}/payables/expenses`));
    expect(waiting.items.map((e) => e.id)).not.toContain(fuel.id);
    await refused(
      send("POST", S, { customerId: carrier, statementNumber: "w1", periodEnd: week1, netPay: 0 }, billing),
      409,
      "carrier-statement-exists",
    );
  });

  it("follows a correction back to its load on the next statement", async () => {
    const next = await enter({
      statementNumber: "W2",
      periodEnd: week2,
      openingBalance: -25,
      netPay: 0,
      closingBalance: -15,
      lines: [
        { description: "Rate correction", freightBill: "FB-1002", amount: 30 },
        { description: "Rate correction", freightBill: "FB-1001", amount: -40 },
        { description: "Misc", amount: -80 },
        { description: "Escrow", amount: 100, remainingBalance: 950 },
      ],
    });
    // "Misc" is what it was last time; a rate correction on a load is linehaul.
    expect(line(next, "Misc")).toMatchObject({ category: "supplies", categorySource: "remembered" });
    expect(line(next, "Escrow")).toMatchObject({ kind: "deduction", category: "escrow" });
    expect(next.loads).toEqual([
      expect.objectContaining({ loadId: short.loadId, paidInAll: 780, difference: -20, applied: 30 }),
      expect.objectContaining({ loadId: whole.loadId, paidInAll: 960, difference: -40, extra: -40 }),
    ]);
    // Last week closed at nothing, and left 900 to take: 1000 now, not 950.
    expect(next.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "opening_balance_differs", amount: -25, blocks: false }),
        expect.objectContaining({ code: "remaining_balance_differs", amount: -50 }),
      ]),
    );
    expect((await record(next.id)).status).toBe("recorded");
    const b = await balances();
    expect(b["1240"]).toBe(-15);
    expect(await invoiceOf(short.invoiceId)).toMatchObject({ balance: 20 });
    await agree();
  });

  it("asks about a load paid already some other way", async () => {
    const paid = await haul("FB-1005", 700, ago(20));
    await ok(
      send("POST", "/v1/payments", {
        customerId: carrier,
        method: "ach",
        receivedOn: ago(15),
        amount: 700,
        applications: [{ invoiceId: paid.invoiceId, amount: 700 }],
      }),
      201,
    );
    const was = await balances();
    const s = await enter({
      statementNumber: "W3",
      periodEnd: week3,
      openingBalance: -15,
      netPay: 685,
      paidOn: week3,
      lines: [{ description: "Linehaul", freightBill: "FB-1005", amount: 700 }],
    });
    expect(codes(s)).toEqual(["treatment_needed"]);
    await refused(send("POST", `${S}/${s.id}/record`, undefined, billing), 409, "carrier-statement-blocked");
    await ok(
      send("PATCH", `${S}/${s.id}`, { loads: [{ loadId: paid.loadId, treatment: "counted" }] }, billing),
    );
    const done = await record(s.id);
    expect(done).toMatchObject({ paymentId: null, effects: { counted: 700, applied: 0, otherIncome: 0 } });
    // The bank had 700; it is 685 with what was owed to the carrier.
    const now = await balances();
    expect((now["1000"] as number) - (was["1000"] as number)).toBe(-15);
    expect(now["1240"] ?? 0).toBe(0);
    expect(now["4000"]).toBe(was["4000"]);
    await agree();
  });

  it("takes all of it back when it is voided", async () => {
    await refused(send("POST", `${S}/${first.id}/void`, {}, billing), 400, "validation");
    const made = first.lines.flatMap((l) => l.expenses.filter((e) => e.made).map((e) => e.expenseId));
    expect(made).toHaveLength(3);
    const gone = await ok<Statement>(
      send("POST", `${S}/${first.id}/void`, { reason: "Entered twice" }, billing),
    );
    expect(gone).toMatchObject({ status: "void", voided: { reason: "Entered twice" } });
    expect(await invoiceOf(whole.invoiceId)).toMatchObject({ status: "issued", balance: 1000 });
    expect(await invoiceOf(settled.invoiceId)).toMatchObject({ status: "issued", balance: 600 });
    expect(await ok(send("GET", `/v1/payments/${first.paymentId}`))).toMatchObject({ unapplied: 0 });
    for (const id of made) {
      expect(await ok(send("GET", `/v1/expenses/${id}`))).toMatchObject({ status: "voided" });
    }
    expect(await ok(send("GET", `/v1/expenses/${fuel.id}`))).toMatchObject({ status: "approved" });
    await agree();
    // Its place is free: the same statement, entered again.
    const again = await enter({
      statementNumber: "W1",
      periodEnd: week1,
      netPay: 1000,
      lines: [{ description: "Linehaul", freightBill: "FB-1001", amount: 1000 }],
    });
    await record(again.id);
    expect(await invoiceOf(whole.invoiceId)).toMatchObject({ status: "paid" });
    await agree();
  });

  it("compares an old statement without touching any money", async () => {
    const was = await balances();
    const old = await haul("FB-0900", 400, ago(40));
    const invoiced = await balances();
    const s = await enter({
      periodEnd: ago(35),
      netPay: 325,
      historyOnly: true,
      lines: [
        { description: "Linehaul", freightBill: "FB-0900", amount: 375 },
        { description: "Insurance", amount: -50 },
      ],
    });
    expect(s.effects).toMatchObject({ applied: 0, expensesMade: 0 });
    await record(s.id);
    const unpaid = await ok<{ items: Rec[] }>(send("GET", `${S}?unpaid=true&limit=100`));
    expect(unpaid.items.map((x) => x.id)).not.toContain(s.id);
    expect(await invoiceOf(old.invoiceId)).toMatchObject({ balance: 400 });
    expect(await balances()).toEqual(invoiced);
    expect(was["1240"]).toBe(invoiced["1240"]);
    await agree();
  });

  it("says what each load was to pay, what was paid, and which are on no statement", async () => {
    const missing = await haul("FB-1006", 900, ago(20));
    const L = `${S}/loads`;
    const all = await ok<{ items: Rec[] }>(send("GET", L, undefined, billing));
    const state = Object.fromEntries(all.items.map((l) => [l.customerRef, [l.state, l.difference]]));
    expect(state).toMatchObject({
      "FB-0900": ["short", -25],
      "FB-1001": ["short", -40],
      "FB-1002": ["short", -770],
      "FB-1005": ["paid", 0],
      "FB-1006": ["missing", null],
    });
    const { items } = await ok<{ items: Rec[] }>(
      send("GET", `${L}?state=missing&sort=-deliveredAt`, undefined, billing),
    );
    expect(items[0]).toMatchObject({ loadId: missing.loadId, quoted: 900, paid: null });
    await expectPages(t.app, billing, L);
    await expectPages(t.app, billing, `${L}?sort=-difference`);
    await expectPages(t.app, billing, `${L}?sort=loadNumber`);
    const attention = await ok<{ items: Array<{ kind: string; subject: { id: string } }> }>(
      send("GET", "/v1/attention?section=billing", undefined, billing),
    );
    const late = attention.items.filter((i) => i.kind === "load_not_on_statement").map((i) => i.subject.id);
    expect(late).toContain(missing.loadId);
    expect(late).not.toContain(whole.loadId);
  });

  it("reads pasted lines without keeping them", async () => {
    const seen = await ok<{ lines: Rec[]; skipped: Rec[]; total: number }>(
      send(
        "POST",
        `${S}/preview`,
        { customerId: carrier, text: "Freight bill,Description,Net\nFB-1006,Linehaul,880\n,Misc,-10\n,x," },
        billing,
      ),
    );
    expect(seen.total).toBe(870);
    expect(seen.lines[0]).toMatchObject({ category: "linehaul", loadNumber: expect.any(String) });
    expect(seen.lines[1]).toMatchObject({ category: "supplies", categorySource: "remembered" });
    expect(seen.skipped).toEqual([{ row: 4, reason: "no amount" }]);
  });

  it("warns of an expense that looks like the same money, and of a line seen before", async () => {
    const toll = await spent("toll", 42, ago(10));
    const s = await enter({
      statementNumber: "W5",
      periodEnd: ago(7),
      netPay: 0,
      closingBalance: -42,
      lines: [{ description: "Tolls", amount: -42, occurredOn: ago(9) }],
    });
    expect(s.checks).toContainEqual(
      expect.objectContaining({ code: "expense_maybe_counted", expenseIds: [toll.id] }),
    );
    const twice = await enter({
      statementNumber: "W6",
      periodEnd: ago(1),
      netPay: 0,
      closingBalance: -42,
      lines: [{ description: "Tolls", amount: -42, occurredOn: ago(9) }],
    });
    await record(s.id);
    const now = await ok<Statement>(send("GET", `${S}/${twice.id}`));
    expect(codes(now)).toContain("line_repeated");
    expect((await send("DELETE", `${S}/${twice.id}`, undefined, billing)).status).toBe(204);
    expect((await send("GET", `${S}/${twice.id}`)).status).toBe(404);
    await agree();
  });

  it("refuses what doesn't fit", async () => {
    const other = (await ok(send("POST", "/v1/customers", { name: "Another" }), 201)).id;
    const base = { customerId: other, periodEnd: week3, netPay: 0 };
    await refused(
      send("POST", S, { ...base, lines: [{ description: "x", amount: 5, loadId: bare.loadId }] }),
      422,
      "link-unavailable",
    );
    await refused(
      send("POST", S, {
        ...base,
        lines: [{ description: "x", amount: 5, kind: "earning", category: "fuel" }],
      }),
      400,
      "validation",
    );
    await refused(
      send("POST", S, { ...base, loads: [{ loadId: bare.loadId, treatment: "extra" }] }),
      400,
      "validation",
    );
    const early = await enter({ customerId: other, periodEnd: ago(-3), netPay: 0 });
    expect(codes(early)).toEqual(["not_over_yet"]);
    await refused(send("DELETE", `/v1/loads/${bare.loadId}`), 409, "load-invoiced");
  });

  it("lists, sorts and searches them, for whoever sees payments", async () => {
    await expectPages(t.app, billing, S);
    await expectPages(t.app, billing, `${S}?sort=-periodEnd`);
    await expectPages(t.app, billing, `${S}?sort=customerName`);
    const found = await ok<{ items: Rec[] }>(send("GET", `${S}?q=FB-1005&status=recorded`));
    expect(found.items.map((s) => s.statementNumber)).toEqual(["W3"]);
    expect(found.items[0]).toMatchObject({ earnings: 700, deductions: 0, customerName: "Big Carrier" });
    await refused(send("GET", S, undefined, dispatcher), 403, "insufficient_scope");
  });

  it("can be switched off, and still be voided then", async () => {
    const on = await enter({ statementNumber: "W7", periodEnd: ago(2), netPay: 0 });
    await record(on.id);
    await ok(send("PATCH", "/v1/settings/features", { carrier_statements: false }));
    await refused(
      send("POST", S, { customerId: carrier, periodEnd: ago(1), netPay: 0 }, billing),
      403,
      "feature-off",
    );
    await ok(send("POST", `${S}/${on.id}/void`, { reason: "no longer leased" }, billing));
    await ok(send("PATCH", "/v1/settings/features", { carrier_statements: true }));
  });
});

// Found by the independent review of this feature.
describe("money recorded some other way, shared invoices and the cash basis", () => {
  const paidByHand = (invoiceId: string, amount: number) =>
    ok(
      send("POST", "/v1/payments", {
        customerId: carrier,
        method: "ach",
        receivedOn: ago(12),
        amount,
        applications: [{ invoiceId, amount }],
      }),
      201,
    );
  let n = 0;
  // One load's money, all of it sent.
  const pays = (freightBill: string, amount: number, more: Record<string, unknown> = {}) =>
    enter({
      statementNumber: `R${++n}`,
      periodEnd: ago(9),
      netPay: amount,
      lines: [{ description: "Linehaul", freightBill, amount }],
      ...more,
    });
  const choose = (s: Statement, loadId: string, treatment: string) =>
    ok<Statement>(send("PATCH", `${S}/${s.id}`, { loads: [{ loadId, treatment }] }, billing));
  const summary = async (a: string, b: string, on: string) => {
    const loads = [await haul(a, 1000, on, false), await haul(b, 1000, on, false)];
    const invoice = await ok(
      send("POST", "/v1/invoices", { loadIds: loads.map((l) => l.loadId), invoicedOn: on }),
      201,
    );
    return { invoiceId: invoice.id, a: loads[0]?.loadId as string, b: loads[1]?.loadId as string };
  };

  it("asks when a part-paid invoice may have had this very money", async () => {
    const l = await haul("FB-2001", 1000, ago(20));
    await paidByHand(l.invoiceId, 900);
    const s = await pays("FB-2001", 900);
    expect(codes(s)).toContain("treatment_needed");
    expect(s.effects).toMatchObject({ applied: 0, otherIncome: 0 });
    const counted = await choose(s, l.loadId, "counted");
    expect(counted.checks.filter((c) => c.blocks)).toEqual([]);
    await record(s.id);
    // What is left can be paid by a later one without asking again.
    const rest = await pays("FB-2001", 100, { periodEnd: ago(8) });
    expect(rest.effects).toMatchObject({ applied: 100, otherIncome: 0 });
    await record(rest.id);
    const unpaid = await ok<{ items: Rec[] }>(send("GET", `${S}?unpaid=true&limit=100`));
    expect(unpaid.items.map((x) => x.id)).toContain(rest.id);
    expect(await invoiceOf(l.invoiceId)).toMatchObject({ status: "paid" });
    await agree();
  });

  it("asks again when a counted statement is voided and entered again", async () => {
    const l = await haul("FB-2002", 1000, ago(20));
    await paidByHand(l.invoiceId, 1000);
    const s = await choose(await pays("FB-2002", 1000), l.loadId, "counted");
    await record(s.id);
    const correction = await pays("FB-2002", 50, { periodEnd: ago(8) });
    expect(correction.effects).toMatchObject({ otherIncome: 50 });
    await record(correction.id);
    await ok(send("POST", `${S}/${s.id}/void`, { reason: "typo" }, billing));
    const again = await pays("FB-2002", 1000);
    expect(codes(again)).toContain("treatment_needed");
    expect(again.effects).toMatchObject({ otherIncome: 0 });
    expect((await send("DELETE", `${S}/${again.id}`, undefined, billing)).status).toBe(204);
  });

  it("writes off only the load's own part of a shared invoice", async () => {
    const i = await summary("FB-2003", "FB-2004", ago(20));
    await record((await pays("FB-2003", 900)).id);
    const s = await choose(await pays("FB-2003", 20, { periodEnd: ago(8) }), i.a, "settle");
    expect(s.effects).toMatchObject({ applied: 20, shortPaid: 80, otherIncome: 0 });
    await record(s.id);
    expect(await invoiceOf(i.invoiceId)).toMatchObject({ balance: 1000 });
    // A correction on the paid load is not the other load's money.
    const more = await pays("FB-2003", 30, { periodEnd: ago(7) });
    expect(more.effects).toMatchObject({ applied: 0, otherIncome: 30 });
    await record(more.id);
    const other = await pays("FB-2004", 1000, { periodEnd: ago(7) });
    expect(other.effects).toMatchObject({ applied: 1000, otherIncome: 0 });
    await record(other.id);
    expect(await invoiceOf(i.invoiceId)).toMatchObject({ status: "paid" });
    await agree();
  });

  it("doesn't guess what a load is short when other money is on the invoice", async () => {
    const i = await summary("FB-2005", "FB-2006", ago(20));
    await paidByHand(i.invoiceId, 900);
    const s = await pays("FB-2005", 20);
    expect(codes(s)).toContain("treatment_needed");
    expect(codes(await choose(s, i.a, "settle"))).toContain("settle_unclear");
    expect((await choose(s, i.a, "apply")).effects).toMatchObject({ applied: 20, shortPaid: 0 });
    expect((await send("DELETE", `${S}/${s.id}`, undefined, billing)).status).toBe(204);
  });

  const takeOff = async (s: Statement) => {
    const p = await ok<{ applications: Rec[] }>(send("GET", `/v1/payments/${s.paymentId}`));
    const path = `/v1/payments/${s.paymentId}/applications/${p.applications[0]?.id}/reverse`;
    return send("POST", path, { reason: "wrong invoice" });
  };

  it("asks while the load's own money waits on account", async () => {
    const l = await haul("FB-2011", 1000, ago(20));
    const s = await record((await pays("FB-2011", 1000)).id);
    expect((await takeOff(s)).status).toBeLessThan(300);
    const more = await pays("FB-2011", 20, { periodEnd: ago(8) });
    expect(codes(more)).toContain("treatment_needed");
    const settle = await choose(more, l.loadId, "settle");
    expect(codes(settle)).toContain("settle_unclear");
    expect(settle.effects).toMatchObject({ shortPaid: 0 });
    expect(settle.loads).toMatchObject([{ treatment: null, choice: "settle" }]);
    expect(more.loads).toMatchObject([{ treatment: null, choice: null }]);
    await ok(
      send("POST", `/v1/payments/${s.paymentId}/applications`, {
        applications: [{ invoiceId: l.invoiceId, amount: 1000 }],
      }),
    );
    const now = await ok<Statement>(send("PATCH", `${S}/${more.id}`, { loads: [] }, billing));
    expect(now.effects).toMatchObject({ applied: 0, otherIncome: 20 });
    await record(more.id);
    // Another load of the same statement on account says nothing of this one.
    await haul("FB-2012", 1000, ago(20));
    await haul("FB-2013", 500, ago(20), false);
    const both = await enter({
      statementNumber: "R-both",
      periodEnd: ago(9),
      netPay: 1400,
      lines: [
        { description: "Linehaul", freightBill: "FB-2012", amount: 900 },
        { description: "Linehaul", freightBill: "FB-2013", amount: 500 },
      ],
    });
    await record(both.id);
    const last = await pays("FB-2012", 20, { periodEnd: ago(8) });
    expect(last.effects).toMatchObject({ applied: 20 });
    await agree();
  });

  it("pays a short pay the carrier made good, on a shared invoice", async () => {
    const i = await summary("FB-2014", "FB-2015", ago(20));
    const s = await choose(await pays("FB-2014", 900), i.a, "settle");
    await record(s.id);
    await record((await pays("FB-2015", 1000)).id);
    const inv = await ok<{ adjustments: Rec[] }>(
      send("GET", `/v1/payments/${(await ok<Statement>(send("GET", `${S}/${s.id}`))).paymentId}`),
    );
    const adjustment = inv.adjustments[0]?.id;
    const back = await send("POST", `/v1/invoices/${i.invoiceId}/adjustments/${adjustment}/reverse`, {
      reason: "agreed to pay",
    });
    expect(back.status, await back.clone().text()).toBeLessThan(300);
    const rest = await pays("FB-2014", 100, { periodEnd: ago(8) });
    expect(codes(rest)).toContain("treatment_needed");
    const pay = await choose(rest, i.a, "apply");
    expect(pay.effects).toMatchObject({ applied: 100, otherIncome: 0 });
    await record(pay.id);
    expect(await invoiceOf(i.invoiceId)).toMatchObject({ status: "paid" });
    await agree();
  });

  it("asks once about money entered by hand, and points out what waits on account", async () => {
    const l = await haul("FB-2016", 1000, ago(20));
    await paidByHand(l.invoiceId, 400);
    const s = await choose(await pays("FB-2016", 600), l.loadId, "apply");
    await record(s.id);
    const more = await pays("FB-2016", 30, { periodEnd: ago(8) });
    expect(codes(more)).toEqual(expect.not.arrayContaining(["treatment_needed"]));
    expect(more.effects).toMatchObject({ otherIncome: 30 });
    await haul("FB-2017", 777, ago(20));
    await ok(
      send("POST", "/v1/payments", {
        customerId: carrier,
        method: "ach",
        receivedOn: ago(8),
        amount: 777,
      }),
      201,
    );
    expect(codes(await pays("FB-2017", 777))).toContain("payment_maybe_counted");
  });

  it("counts a cost it made with the money, whichever side of the week's end that came", async () => {
    await haul("FB-2018", 1000, ago(20));
    const cash = (on: string) => balances(on, "cash");
    const was = { before: await cash(ago(10)), after: await cash(today) };
    const s = await pays("FB-2018", 1000, {
      netPay: 400,
      lines: [
        { description: "Linehaul", freightBill: "FB-2018", amount: 1000 },
        { description: "Repair", amount: -600, occurredOn: ago(11) },
      ],
    });
    await record(s.id);
    expect(await cash(today)).toEqual(was.after);
    // Sent the day before the last day it covers.
    await ok(send("PATCH", `${S}/${s.id}`, { paidOn: ago(10) }, billing));
    const now = await cash(ago(10));
    expect((now["4000"] ?? 0) - (was.before["4000"] ?? 0)).toBe(-1000);
    expect((now["1000"] ?? 0) - (was.before["1000"] ?? 0)).toBe(400);
    expect(now["2050"] ?? 0).toBe(was.before["2050"] ?? 0);
    expect(now["1240"] ?? 0).toBe(was.before["1240"] ?? 0);
    await agree();
  });

  it("won't pay a load that is another customer's by now", async () => {
    const l = await haul("FB-2007", 500, ago(20), false);
    const s = await pays("FB-2007", 500);
    const other = (await ok(send("POST", "/v1/customers", { name: "New owner" }), 201)).id;
    await ok(send("PATCH", `/v1/loads/${l.loadId}`, { customerId: other }));
    expect(codes(await ok<Statement>(send("GET", `${S}/${s.id}`)))).toContain("load_of_another");
    await refused(send("POST", `${S}/${s.id}/record`, undefined, billing), 409, "carrier-statement-blocked");
  });

  it("counts on the cash basis from the day the money came", async () => {
    await haul("FB-2008", 1000, ago(20));
    const was = {
      cash: await balances(today, "cash"),
      earlier: await balances(ago(5), "cash"),
      accrual: await balances(),
    };
    const s = await pays("FB-2008", 1000, {
      netPay: 940,
      lines: [
        { description: "Linehaul", freightBill: "FB-2008", amount: 1000 },
        { description: "Bonus", category: "other", kind: "earning", amount: 40 },
        { description: "Escrow", amount: -100 },
      ],
    });
    await record(s.id);
    expect(await balances(today, "cash")).toEqual(was.cash);
    expect(((await balances())["1240"] ?? 0) - (was.accrual["1240"] ?? 0)).toBe(940);
    await ok(send("PATCH", `${S}/${s.id}`, { paidOn: ago(4) }, billing));
    expect(await balances(ago(5), "cash")).toEqual(was.earlier);
    const now = await balances(today, "cash");
    expect((now["4000"] as number) - (was.cash["4000"] as number)).toBe(-1000);
    expect((now["1000"] as number) - (was.cash["1000"] as number)).toBe(940);
    expect(now["1240"] ?? 0).toBe(was.cash["1240"] ?? 0);
    await agree();
    // Not paid after all, then void: nothing of it is left on either basis.
    await ok(send("PATCH", `${S}/${s.id}`, { paidOn: null }, billing));
    expect(await balances(today, "cash")).toEqual(was.cash);
    await ok(send("PATCH", `${S}/${s.id}`, { paidOn: ago(4) }, billing));
    await ok(send("POST", `${S}/${s.id}/void`, { reason: "test" }, billing));
    expect(await balances(today, "cash")).toEqual(was.cash);
    await agree();
  });

  it("posts what an older server took off the queue during an upgrade", async () => {
    await haul("FB-2009", 300, ago(20));
    await balances();
    const s = await pays("FB-2009", 300);
    await record(s.id);
    await t.db.execute(sql`delete from ledger_dirty`);
    const checked = async () =>
      (await ok<{ items: Array<{ difference: number }> }>(send("GET", `${A}/checks?asOf=${today}`))).items;
    expect((await checked()).some((c) => c.difference !== 0)).toBe(true);
    await markStatements(t.db);
    expect((await checked()).every((c) => c.difference === 0)).toBe(true);
  });

  it("records, voids and invoices at once without a deadlock", async () => {
    const actor = {
      kind: "token",
      label: "user",
      clientId: "test",
      scopes: [],
      principalId: (await t.db.execute(sql`select id from principal limit 1`)).rows[0]?.id,
    } as unknown as SignedIn;
    const drafts: Statement[] = [];
    const bareLoads: string[] = [];
    for (let i = 0; i < 6; i++) {
      const l = await haul(`FB-21${i}0`, 100, ago(20), i < 3);
      if (i >= 3) bareLoads.push(l.loadId);
      drafts.push(await pays(`FB-21${i}0`, 100, { periodEnd: ago(6 - (i % 3)) }));
    }
    const [a, b, ...rest] = drafts;
    await record((a as Statement).id);
    await record((b as Statement).id);
    const done = await Promise.allSettled([
      ...rest.map((s) => t.db.transaction((tx) => recordStatement(tx, actor, s.id))),
      ...[a, b].map((s) => t.db.transaction((tx) => voidStatement(tx, actor, (s as Statement).id, "race"))),
      ...bareLoads.map((loadId) => ok(send("POST", "/v1/invoices", { loadId, invoicedOn: ago(20) }), 201)),
    ]);
    expect(done.filter((d) => d.status === "rejected")).toEqual([]);
    await agree();
  });

  it("takes income a statement gave a load with no invoice once at the month's end", async () => {
    const on = `${ago(45).slice(0, 7)}-10`;
    const last = new Date(Date.UTC(Number(on.slice(0, 4)), Number(on.slice(5, 7)), 0))
      .toISOString()
      .slice(0, 10);
    const l = await haul("FB-2010", 1000, on, false);
    const unbilled = async () =>
      (await ok<{ unbilled: { amount: number } }>(send("GET", `${A}/close?through=${last}`))).unbilled.amount;
    const was = await unbilled();
    const s = await choose(await pays("FB-2010", 1000, { periodEnd: last }), l.loadId, "extra");
    await record(s.id);
    expect(was - (await unbilled())).toBe(1000);
    // Taken back by a later one, it is still to be billed.
    await record((await pays("FB-2010", -1000, { periodEnd: last, netPay: 0, closingBalance: -1000 })).id);
    expect(await unbilled()).toBe(was);
  });

  it("says nothing would happen for history only, and refuses sums that can't be kept", async () => {
    const s = await enter({
      periodEnd: ago(3),
      netPay: 90,
      historyOnly: true,
      lines: [
        { description: "Bonus", kind: "earning", category: "other", amount: 100 },
        { description: "Escrow", amount: -20 },
        { description: "Fuel discount", kind: "deduction", category: "fuel", amount: 10 },
      ],
    });
    expect(Object.values(s.effects).every((v) => v === 0)).toBe(true);
    await refused(
      send("POST", S, { customerId: carrier, periodEnd: ago(3), netPay: 9_999_999_999.99 }, billing),
      400,
      "validation",
    );
  });

  it("stays quick with a year of long statements before it", async () => {
    await t.db.execute(sql`
      with made as (
        insert into carrier_statement (id, customer_id, statement_number, period_end, net_pay, history_only,
          created_by, recorded_at, recorded_by)
        select gen_random_uuid(), ${carrier}, 'big' || g, ${ago(5)}::date - g * 7, 0, true, p.id, now(), p.id
        from generate_series(1, 52) g, (select id from principal limit 1) p returning id
      )
      insert into carrier_statement_line (id, statement_id, position, kind, description, amount, remaining_balance)
      select gen_random_uuid(), m.id, i, 'deduction', 'Payment plan ' || i, -1, 100 from made m, generate_series(1, 500) i`);
    const s = await enter({
      periodEnd: ago(3),
      netPay: 0,
      statementNumber: "long",
      historyOnly: true,
      lines: Array.from({ length: 500 }, (_, i) => ({
        description: `New plan ${i}`,
        amount: -1,
        remainingBalance: 99,
      })),
    });
    const at = performance.now();
    await ok(send("GET", `${S}/${s.id}`));
    expect(performance.now() - at).toBeLessThan(3000);
  });
});
