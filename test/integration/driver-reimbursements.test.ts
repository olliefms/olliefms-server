import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { markStatements } from "../../src/accounting/post.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { events, job, ledgerDirty, settlementLine } from "../../src/db/schema/index.js";
import { NOTIFICATION_TYPES } from "../../src/notifications/catalog.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Drivers paid back outside a settlement statement (docs/design/paid-outside.md).

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const PAID = "/v1/driver-reimbursements";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let billing: H;
let dispatcher: H;
let driverUser: H;
let n = 0;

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
async function refused(res: Response | Promise<Response>, status: number, slug: string): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  const body = (await r.json()) as Rec;
  expect(body.type).toBe(`${PROBLEM}${slug}`);
  return body;
}
const itemsOf = async (h: H, path: string) =>
  ((await ok(send(h, "GET", path))) as unknown as { items: Rec[] }).items;

const newDriver = (extra: Record<string, unknown> = {}) =>
  ok(send(owner, "POST", "/v1/drivers", { name: `Paid driver ${++n}`, ...extra }), 201);
// What a driver spent of their own for the fleet, approved.
const spent = (driverId: string, amount: number, incurredOn: string, extra: Record<string, unknown> = {}) =>
  ok(
    send(owner, "POST", "/v1/expenses", {
      category: "other",
      amount,
      incurredOn,
      paidBy: "driver",
      chargeTo: "fleet",
      paymentRef: "4242",
      driverId,
      approve: { waiveDocuments: { reason: "Test" } },
      ...extra,
    }),
    201,
  );
const draft = (driverId: string, periodStart: string, periodEnd: string) =>
  ok(send(billing, "POST", "/v1/settlements", { driverId, periodStart, periodEnd, payDate: periodEnd }), 201);
const lines = (s: Rec) => (s.lines as Rec[]).map((l) => [l.kind, l.amount]);
const owed = async (driverId: string) =>
  (await itemsOf(owner, `/v1/expenses?owedToDriver=true&driverId=${driverId}`)).map((e) => e.id);
const pay = (expenseIds: string[], extra: Record<string, unknown> = {}, h: H = billing) =>
  send(h, "POST", PAID, { expenseIds, paidOn: "2026-09-16", method: "ach", ...extra });

beforeAll(async () => {
  t = await testApp();
  for (const role of ["owner", "billing", "dispatcher", "driver"] as const) {
    await createUser(t, { username: `dr-${role}`, password: PASSWORD, roles: [role] });
  }
  owner = (await accessTokenFor(t, "dr-owner")).headers;
  billing = (await accessTokenFor(t, "dr-billing")).headers;
  dispatcher = (await accessTokenFor(t, "dr-dispatcher")).headers;
  driverUser = (await accessTokenFor(t, "dr-driver")).headers;
});
afterAll(async () => {
  await t?.stop();
});

describe("a reimbursement paid outside a statement", () => {
  // One trip's hotels, rides and rental car, paid back by one bank transfer.
  const TRIP = [189.4, 152.18, 139.99, 121.5, 24.61, 18.72, 31.05, 22.9, 16.45, 27.3, 78];
  const LINK = "https://app.mercury.com/transactions/abc";

  it("clears a trip's expenses from every draft with one payment, and undoes it", async () => {
    const d = await newDriver();
    const ids: string[] = [];
    for (const [i, amount] of TRIP.entries()) {
      ids.push((await spent(d.id, amount, `2026-09-${String(2 + (i % 10)).padStart(2, "0")}`)).id);
    }
    const s = await draft(d.id, "2026-12-20", "2026-12-26");
    expect(s).toMatchObject({ earnings: 822.1, netPay: 822.1 });
    expect(await owed(d.id)).toHaveLength(11);

    const wrong = await refused(pay(ids, { amount: 800 }), 409, "expense-state");
    expect(wrong.amount).toBe(822.1);
    const h = { ...billing, "idempotency-key": "charleston" };
    const paid = await ok(pay(ids, { amount: 822.1, reference: LINK }, h), 201);
    expect(paid).toMatchObject({
      driverId: d.id,
      paidOn: "2026-09-16",
      method: "ach",
      reference: LINK,
      amount: 822.1,
      inBooks: false,
      undone: null,
    });
    expect(paid.expenses).toHaveLength(11);
    expect(await ok(pay(ids, { amount: 822.1, reference: LINK }, h), 201)).toEqual(paid);

    // Off the draft that was open, and nobody is owed them.
    const after = await ok(send(billing, "GET", `/v1/settlements/${s.id}`));
    expect(after).toMatchObject({ earnings: 0, netPay: 0, lines: [], held: [] });
    expect(await owed(d.id)).toEqual([]);

    // The expense is what it was, and says how it was paid.
    const e = await ok(send(owner, "GET", `/v1/expenses/${ids[0]}`));
    expect(e).toMatchObject({
      status: "approved",
      paidBy: "driver",
      paymentRef: "4242",
      chargeTo: "fleet",
      approvedAmount: 189.4,
      payEffect: { kind: "reimburse", amount: 189.4 },
      reimbursement: { id: paid.id, paidOn: "2026-09-16", method: "ach", reference: LINK, amount: 189.4 },
    });

    await refused(send(billing, "POST", `${PAID}/${paid.id}/undo`, {}), 400, "validation");
    const undone = await ok(send(billing, "POST", `${PAID}/${paid.id}/undo`, { reason: "Wrong driver" }));
    expect(undone).toMatchObject({ amount: 822.1, undone: { reason: "Wrong driver" } });
    expect(undone.expenses).toHaveLength(11);
    expect(await ok(send(billing, "POST", `${PAID}/${paid.id}/undo`, { reason: "Again" }))).toEqual(undone);
    expect(await ok(send(billing, "GET", `/v1/settlements/${s.id}`))).toMatchObject({ netPay: 822.1 });

    // Both are in the expense's history, each once, with what it was and became.
    const log = await t.db
      .select({ type: events.type, payload: events.payload })
      .from(events)
      .where(and(eq(events.entityKind, "expense"), eq(events.entityId, ids[0] as string)))
      .orderBy(asc(events.id));
    expect(log.slice(-2)).toMatchObject([
      {
        type: "expense.updated",
        payload: {
          changed: ["reimbursement"],
          before: { reimbursement: null },
          after: { reimbursement: { id: paid.id, reference: LINK } },
        },
      },
      {
        type: "expense.updated",
        payload: {
          changed: ["reimbursement"],
          before: { reimbursement: { id: paid.id } },
          after: { reimbursement: null },
        },
      },
    ]);
    expect(log.filter((e) => e.type === "expense.updated")).toHaveLength(2);
    // Whoever reads the history without the driver's pay learns neither the
    // payment nor why it was undone.
    const seen = await itemsOf(dispatcher, `/v1/events?entityKind=expense&entityId=${ids[0]}`);
    expect(seen.filter((x) => x.type === "expense.updated")).toHaveLength(2);
    expect(JSON.stringify(seen)).not.toMatch(/Wrong driver|mercury/);

    // And it can be recorded again.
    const again = await ok(pay(ids), 201);
    expect((await itemsOf(billing, `${PAID}?driverId=${d.id}`)).map((r) => r.id)).toEqual([
      again.id,
      paid.id,
    ]);
    expect((await itemsOf(billing, `${PAID}?driverId=${d.id}&undone=false`)).map((r) => r.id)).toEqual([
      again.id,
    ]);
    expect(await ok(send(billing, "GET", `${PAID}/${again.id}`))).toEqual(again);
  });

  it("keeps the expense as it is until the payment is undone; notes may change", async () => {
    const d = await newDriver();
    const e = await spent(d.id, 60, "2026-09-02");
    const paid = await ok(pay([e.id]), 201);
    const path = `/v1/expenses/${e.id}`;
    const no = await refused(send(owner, "PATCH", path, { amount: 70 }), 409, "expense-state");
    expect(no.reimbursementId).toBe(paid.id);
    await refused(send(owner, "POST", `${path}/void`, { reason: "Duplicate" }), 409, "expense-state");
    await refused(
      send(owner, "POST", `${path}/review`, { decision: "reject", note: "No" }),
      409,
      "expense-state",
    );
    await refused(pay([e.id]), 409, "expense-state");
    expect(await ok(send(owner, "PATCH", path, { notes: "Hotel" }))).toMatchObject({
      status: "approved",
      reimbursement: { id: paid.id },
    });
    await ok(send(billing, "POST", `${PAID}/${paid.id}/undo`, { reason: "Mistake" }));
    await ok(send(owner, "PATCH", path, { amount: 70 }));
  });

  it("takes only what one driver is owed, all of it or none", async () => {
    const d = await newDriver();
    const other = await newDriver();
    const good = await spent(d.id, 10, "2026-09-02");
    const company = await spent(d.id, 10, "2026-09-02", { paidBy: "company", approve: {} });
    const own = await spent(d.id, 10, "2026-09-02", { chargeTo: "driver", approve: {} });
    const waiting = await spent(d.id, 10, "2026-09-02", { approve: undefined });
    for (const bad of [company, own, waiting]) {
      expect((await refused(pay([good.id, bad.id]), 409, "expense-state")).expenseId).toBe(bad.id);
    }
    await refused(pay([good.id, (await spent(other.id, 5, "2026-09-02")).id]), 400, "validation");
    await refused(pay([good.id, "019b0000-0000-7000-8000-000000000000"]), 422, "link-unavailable");
    await refused(pay([good.id], { paidOn: "2026-09-01" }), 400, "validation");
    await refused(pay([good.id], { paidOn: "2099-01-01" }), 400, "validation");
    await refused(pay([]), 400, "validation");
    expect(await owed(d.id)).toEqual([good.id]);

    // One on an approved statement was paid there.
    const s = await draft(d.id, "2026-09-01", "2026-09-07");
    expect(lines(s)).toEqual([["reimbursement", 10]]);
    await ok(send(billing, "POST", `/v1/settlements/${s.id}/approve`));
    expect(await owed(d.id)).toEqual([]);
    await refused(pay([good.id]), 409, "settled");
  });

  it("pays back the part approved, and names one expense once", async () => {
    const d = await newDriver();
    const e = await spent(d.id, 100, "2026-09-02", {
      approve: { approvedAmount: 80, note: "Minibar", waiveDocuments: { reason: "Test" } },
    });
    expect(await ok(pay([e.id, e.id]), 201)).toMatchObject({ amount: 80, expenses: [{ amount: 80 }] });
  });

  it("refuses to approve a draft reviewed before a payment took something off it", async () => {
    const d = await newDriver();
    const e = await spent(d.id, 40, "2026-09-02");
    await spent(d.id, 5, "2026-09-03");
    const s = await draft(d.id, "2026-09-01", "2026-09-07");
    await ok(pay([e.id]), 201);
    const saw = {
      earnings: s.earnings,
      deductions: s.deductions,
      netPay: s.netPay,
      carriedOut: s.carriedOut,
    };
    await refused(send(billing, "POST", `/v1/settlements/${s.id}/approve`, saw), 409, "settlement-changed");
    expect(await ok(send(billing, "POST", `/v1/settlements/${s.id}/approve`))).toMatchObject({ netPay: 5 });
  });

  it("counts an expense once when two record it at the same moment", async () => {
    const d = await newDriver();
    const e = await spent(d.id, 40, "2026-09-02");
    const both = await Promise.all([pay([e.id]), pay([e.id])]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it("is never paid both ways when an approval, a payment and an undo meet", async () => {
    for (let round = 0; round < 8; round++) {
      const d = await newDriver();
      const ids = [await spent(d.id, 40, "2026-09-02"), await spent(d.id, 5, "2026-09-03")].map((e) => e.id);
      const s = await draft(d.id, "2026-09-01", "2026-09-07");
      const first = round % 2 ? await ok(pay([ids[0] as string]), 201) : undefined;
      const all = await Promise.all([
        send(billing, "POST", `/v1/settlements/${s.id}/approve`),
        pay([...ids].reverse()),
        ...(first ? [send(billing, "POST", `${PAID}/${first.id}/undo`, { reason: "Race" })] : []),
      ]);
      for (const r of all) expect([200, 201, 409], await r.clone().text()).toContain(r.status);
      const { rows } = await t.db.execute(sql`
        select r.expense_id from reimbursed_expense r
        join settlement_line l on l.expense_id = r.expense_id where r.live`);
      expect(rows).toEqual([]);
    }
  });

  it("can't be paid again by an older server, which doesn't know of the payment", async () => {
    const d = await newDriver();
    const e = await spent(d.id, 40, "2026-09-02");
    const paid = await ok(pay([e.id]), 201);
    const s = await draft(d.id, "2026-09-01", "2026-09-07");
    const line = () =>
      t.db.insert(settlementLine).values({
        settlementId: s.id,
        position: 1,
        kind: "reimbursement",
        driverId: d.id,
        occurredOn: "2026-09-02",
        description: "Other",
        amount: "40.00",
        expenseId: e.id,
      });
    await expect(line()).rejects.toMatchObject({
      cause: { message: expect.stringContaining("paid back outside a statement") },
    });
    await ok(send(billing, "POST", `${PAID}/${paid.id}/undo`, { reason: "Mistake" }));
    await line();
  });

  it("can be undone, not recorded, while expenses are switched off", async () => {
    const d = await newDriver();
    const [one, two] = [await spent(d.id, 40, "2026-09-02"), await spent(d.id, 5, "2026-09-03")];
    const paid = await ok(pay([one.id]), 201);
    const turn = (on: boolean) =>
      ok(send(owner, "PATCH", "/v1/settings/features", { expenses: on, carrier_statements: on, ifta: on }));
    await turn(false);
    try {
      const no = await pay([two.id]);
      expect(no.status, await no.clone().text()).toBeGreaterThanOrEqual(400);
      await ok(send(billing, "POST", `${PAID}/${paid.id}/undo`, { reason: "Mistake" }));
    } finally {
      await turn(true);
    }
    expect(await owed(d.id)).toHaveLength(2);
  });

  it("is the pay office's to record; the driver sees their own", async () => {
    const d = await newDriver();
    const [me] = (await itemsOf(owner, "/v1/idp/users")).filter((u) => u.username === "dr-driver");
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { principalId: me?.principalId ?? me?.id }));
    const e = await spent(d.id, 40, "2026-09-02");
    await refused(pay([e.id], {}, dispatcher), 403, "insufficient_scope");
    await refused(pay([e.id], {}, driverUser), 403, "insufficient_scope");
    await refused(send(dispatcher, "GET", PAID), 403, "insufficient_scope");
    expect((await itemsOf(driverUser, "/v1/expenses?owedToDriver=true")).map((x) => x.id)).toEqual([e.id]);
    await refused(send(dispatcher, "GET", "/v1/expenses?owedToDriver=true"), 403, "insufficient_scope");
    const told = async (id: unknown) =>
      (await t.db.select().from(job).where(eq(job.kind, "notifications.fanout")))
        .map((j) => j.payload as { type: string; entity: { id: string }; data: Rec; target: Rec })
        .filter((p) => p.type === "expense.reimbursed" && p.entity.id === id);
    const today = new Date().toISOString().slice(0, 10);
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

    // Told of a payment made lately, and of its undo; not of an old one put on record.
    const old = await ok(pay([e.id], { paidOn: ago(40) }), 201);
    await ok(send(billing, "POST", `${PAID}/${old.id}/undo`, { reason: "Wrong day" }));
    expect(await told(old.id)).toEqual([]);
    const lately = await ok(pay([e.id], { paidOn: ago(3) }), 201);
    const data = { amount: 40, paidOn: ago(3), method: "ach", expenses: 1, expenseId: e.id };
    const target = { kind: "principal", principalId: me?.principalId ?? me?.id };
    expect(await told(lately.id)).toMatchObject([{ data: { ...data, undone: false }, target }]);
    await ok(send(billing, "POST", `${PAID}/${lately.id}/undo`, { reason: "Bounced" }));
    await ok(send(billing, "POST", `${PAID}/${lately.id}/undo`, { reason: "Again" }));
    const both = await told(lately.id);
    expect(both.map((n) => n.data.undone)).toEqual([false, true]);
    expect(JSON.stringify(both)).not.toMatch(/Bounced/);
    // Nor a driver whose pay goes to an owner-operator: that one got the money.
    const boss = await newDriver({ classification: "owner_operator" });
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { settlesThroughDriverId: boss.id }));
    const through = await ok(pay([e.id], { paidOn: ago(2) }), 201);
    await ok(send(billing, "POST", `${PAID}/${through.id}/undo`, { reason: "Test" }));
    expect(await told(through.id)).toEqual([]);
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { settlesThroughDriverId: null }));
    // Nobody is told what they recorded themselves.
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { principalId: null }));
    const [office] = (await itemsOf(owner, "/v1/idp/users")).filter((u) => u.username === "dr-billing");
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { principalId: office?.principalId ?? office?.id }));
    const own = await ok(pay([e.id], { paidOn: ago(1) }), 201);
    expect(await told(own.id)).toEqual([]);
    await ok(send(billing, "POST", `${PAID}/${own.id}/undo`, { reason: "Test" }));
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { principalId: me?.principalId ?? me?.id }));

    const paid = await ok(pay([e.id], { paidOn: today }), 201);
    const path = `/v1/expenses/${e.id}`;
    expect(await ok(send(driverUser, "GET", path))).toMatchObject({ reimbursement: { id: paid.id } });
    expect(await ok(send(billing, "GET", path))).toMatchObject({ reimbursement: { id: paid.id } });
    expect(await ok(send(dispatcher, "GET", path))).not.toHaveProperty("reimbursement");
    // One who may write everyone's and read only their own learns nothing of another driver's pay.
    const half = await accessTokenFor(t, "dr-owner", [SCOPE.expensesReadSelf, SCOPE.expensesWrite]);
    const theirs = {
      category: "supplies",
      amount: 5,
      incurredOn: "2026-09-02",
      paidBy: "driver",
      driverId: d.id,
    };
    const made = await ok(send(half.headers, "POST", "/v1/expenses", theirs), 201);
    expect(made).toMatchObject({ driverId: d.id, amount: 5 });
    for (const hidden of ["payEffect", "reimbursement", "chargeTo"]) expect(made).not.toHaveProperty(hidden);
    const blind = (await accessTokenFor(t, "dr-owner", [SCOPE.expensesRead])).headers;
    expect(await ok(send(blind, "GET", path))).not.toHaveProperty("reimbursement");
  });
});

it("words the driver's alert", () => {
  const { title, body, path } = NOTIFICATION_TYPES["expense.reimbursed"];
  const entity = { kind: "driver_reimbursement", id: "r1" };
  const many = { amount: 822.1, paidOn: "2026-09-16", method: "ach", expenses: 11, expenseId: null };
  expect([title(many), body(many), path(entity, many)]).toEqual([
    "You were paid back $822.10",
    "11 expenses, by bank transfer, Sep 16",
    "/expenses",
  ]);
  const one = { amount: 40, paidOn: "2026-09-16", method: "other", expenses: 1, expenseId: "e1" };
  expect([body(one), path(entity, one)]).toEqual(["1 expense, Sep 16", "/expenses/e1"]);
  const undone = { ...many, undone: true };
  expect([title(undone), body(undone)]).toEqual([
    "Reimbursement undone: $822.10",
    "The office took back its record. 11 expenses still owed to you",
  ]);
});

it("answers a program that may only record expenses with the one it recorded", async () => {
  const writer = (await accessTokenFor(t, "dr-owner", [SCOPE.expensesWrite])).headers;
  const made = await ok(
    send(writer, "POST", "/v1/expenses", {
      category: "other",
      amount: 12,
      incurredOn: "2026-09-02",
      paidBy: "company",
    }),
    201,
  );
  expect(made).toMatchObject({ id: expect.any(String), amount: 12, status: "submitted" });
  // Nothing about pay, nor what the server filled in from other records.
  for (const hidden of ["payEffect", "reimbursement", "tripId", "truckId", "trailerId", "chargeTo"])
    expect(made).not.toHaveProperty(hidden);
  // The API document promises none of those, or a typed client could not read the answer.
  const doc = (await (await t.app.request("/openapi.json")).json()) as {
    components: { schemas: { Expense: { required: string[] } } };
  };
  expect(Object.keys(made)).toEqual(expect.arrayContaining(doc.components.schemas.Expense.required));
  await refused(send(writer, "GET", `/v1/expenses/${made.id}`), 403, "insufficient_scope");
});

describe("the books", () => {
  const A = "/v1/accounting";
  const balance = async (number: string, asOf: string, basis = "accrual") => {
    const tb = (await ok(
      send(owner, "GET", `${A}/reports/trial-balance?asOf=${asOf}&basis=${basis}`),
    )) as unknown as { accounts: Array<{ number: string; debit: number; credit: number }> };
    const a = tb.accounts.find((x) => x.number === number);
    return a ? Math.round((a.debit - a.credit) * 100) / 100 : 0;
  };
  const agree = async (asOf: string) => {
    for (const c of await itemsOf(owner, `${A}/checks?asOf=${asOf}`)) {
      expect(c, `${c.rule} on ${asOf}`).toMatchObject({ difference: 0 });
    }
  };
  const posted = (id: string) => itemsOf(owner, `${A}/entries?sourceId=${id}`);

  it("post nothing for a payment kept out of them, and clear what is owed for one that isn't", async () => {
    // From before the books start: only what is still owed opens them.
    const old = await newDriver();
    const settledOld = await spent(old.id, 11, "2026-09-02");
    await ok(pay([settledOld.id], { inBooks: true }), 201);
    const base = await (async () => {
      await ok(send(owner, "POST", `${A}/books`, { startsOn: "2026-10-01" }), 201);
      return balance("1200", "2026-10-01");
    })();
    await agree("2026-10-01");
    expect((await posted(settledOld.id)).length).toBe(1);

    const d = await newDriver();
    const lumper = await spent(d.id, 100, "2026-10-05", { category: "lumper" });
    const parking = await spent(d.id, 25, "2026-10-06", { category: "parking" });
    expect(await balance("1200", "2026-10-07")).toBe(base - 125);

    // Kept out: no entry, and the books still show it as owed.
    const out = await ok(pay([lumper.id, parking.id], { paidOn: "2026-10-10" }), 201);
    expect(await posted(out.id)).toEqual([]);
    expect(await balance("1200", "2026-10-10")).toBe(base - 125);
    await agree("2026-10-10");
    await ok(send(billing, "POST", `${PAID}/${out.id}/undo`, { reason: "Book it" }));

    const paid = await ok(pay([lumper.id, parking.id], { paidOn: "2026-10-10", inBooks: true }), 201);
    expect(await balance("1200", "2026-10-09")).toBe(base - 125);
    expect(await balance("1200", "2026-10-10")).toBe(base);
    expect(await balance("1000", "2026-10-10")).toBe(-125);
    // Spent once on either basis: when incurred, or when the driver was paid.
    expect(await balance("5120", "2026-10-10")).toBe(100);
    expect(await balance("5120", "2026-10-09", "cash")).toBe(0);
    expect(await balance("5120", "2026-10-10", "cash")).toBe(100);
    expect(await balance("1200", "2026-10-10", "cash")).toBe(0);
    await agree("2026-10-09");
    await agree("2026-10-10");
    expect(await posted(paid.id)).toHaveLength(1);

    await ok(send(billing, "POST", `${PAID}/${paid.id}/undo`, { reason: "Bounced" }));
    expect(await balance("1200", "2026-10-10")).toBe(base - 125);
    expect(await balance("1000", "2026-10-10")).toBe(0);
    await agree("2026-10-10");

    // Into a closed month and out of one: both land on the first open day. What
    // an older server wrote without a mark is found by the repair.
    const late = await ok(pay([lumper.id, parking.id], { paidOn: "2026-10-10", inBooks: true }), 201);
    expect(await posted(late.id)).toHaveLength(1);
    await ok(send(owner, "POST", `${A}/close`, { through: "2026-10-31" }), 201);
    await ok(send(billing, "POST", `${PAID}/${late.id}/undo`, { reason: "Bounced" }));
    expect(await balance("1200", "2026-10-31")).toBe(base);
    expect(await balance("1200", "2026-11-01")).toBe(base - 125);
    const again = await ok(pay([lumper.id, parking.id], { paidOn: "2026-10-10", inBooks: true }), 201);
    expect(await balance("1200", "2026-11-01")).toBe(base);
    await agree("2026-10-31");
    await agree("2026-11-01");
    await t.db.delete(ledgerDirty);
    await markStatements(t.db);
    const marked = await t.db.select().from(ledgerDirty);
    expect(marked.map((m) => m.sourceId)).toContain(again.id);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, PAID);
  await expectPages(t.app, owner, "/v1/expenses?owedToDriver=true");
});
