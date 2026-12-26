import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { job } from "../../src/db/schema/index.js";
import { scanReceivables } from "../../src/receivables/scan.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Payments received, adjustments, refunds, collections, aging and statements
// (decisions RC4 to RC13, docs/STATE_MACHINES.md section 42).

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "ar-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "ar-dispatch", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "ar-owner")).headers;
  dispatcher = (await accessTokenFor(t, "ar-dispatch")).headers;
});
afterAll(async () => {
  await t?.stop();
});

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
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

let n = 0;
const newCustomer = () =>
  ok(send("POST", "/v1/customers", { name: `AR broker ${++n}`, paymentTermsDays: 30 }), 201);
async function invoiceFor(customerId: string, amount: number, extra: Record<string, unknown> = {}) {
  const l = await ok(
    send("POST", "/v1/loads", {
      customerId,
      kind: "administrative",
      rateItems: [{ type: "other", description: "Guarantee", amount }],
      ...extra,
    }),
    201,
  );
  const inv = await ok(send("POST", "/v1/invoices", { loadId: l.id, invoicedOn: "2026-10-01" }), 201);
  return { load: l, invoice: inv };
}
const getInvoice = (id: string) => ok(send("GET", `/v1/invoices/${id}`));

describe("payments", () => {
  it("pays several invoices from one check, leaves the rest on account, and records a short pay", async () => {
    const c = await newCustomer();
    const a = (await invoiceFor(c.id, 1000)).invoice;
    const b = (await invoiceFor(c.id, 500)).invoice;
    expect(a).toMatchObject({ status: "issued", balance: 1000, amountPaid: 0, amountAdjusted: 0 });

    const pay = await ok(
      send("POST", "/v1/payments", {
        customerId: c.id,
        method: "check",
        reference: "10442",
        receivedOn: "2026-11-05",
        amount: 1500,
        applications: [
          { invoiceId: a.id, amount: 1000 },
          { invoiceId: b.id, amount: 450 },
        ],
        adjustments: [{ invoiceId: b.id, kind: "short_pay", reason: "detention_denied", amount: 50 }],
      }),
      201,
    );
    expect(pay).toMatchObject({ amount: 1500, unapplied: 50, voided: null });
    expect(pay.applications).toHaveLength(2);
    expect(pay.adjustments).toMatchObject([{ kind: "short_pay", reason: "detention_denied", amount: 50 }]);
    expect(await getInvoice(a.id)).toMatchObject({
      status: "paid",
      balance: 0,
      amountPaid: 1000,
      payment: { paidOn: "2026-11-05" },
    });
    expect(await getInvoice(b.id)).toMatchObject({
      status: "paid",
      balance: 0,
      amountPaid: 450,
      amountAdjusted: 50,
    });

    // The money on the invoice, and the load sees it paid.
    const money = await ok(send("GET", `/v1/invoices/${b.id}/payments`));
    expect(money.applications).toMatchObject([{ paymentId: pay.id, amount: 450, reference: "10442" }]);
    expect(money.adjustments).toMatchObject([{ kind: "short_pay", amount: 50 }]);

    // The account shows the credit and the short pay.
    const acct = await ok(send("GET", `/v1/customers/${c.id}/account`));
    expect(acct).toMatchObject({ openBalance: 0, credit: 50, payHistory: { shortPays: 1, shortPaid: 50 } });

    // Void (a bounced check): everything comes off and the invoices owe again.
    const voided = await ok(send("POST", `/v1/payments/${pay.id}/void`, { reason: "NSF" }));
    expect(voided).toMatchObject({ unapplied: 0, voided: { reason: "NSF" } });
    expect(await getInvoice(a.id)).toMatchObject({ status: "issued", balance: 1000, payment: null });
    expect(await getInvoice(b.id)).toMatchObject({ status: "issued", balance: 500, amountAdjusted: 0 });
    // A void payment takes no more.
    await refused(
      send("POST", `/v1/payments/${pay.id}/applications`, { applications: [{ invoiceId: a.id, amount: 1 }] }),
      409,
      "payment-void",
    );
  });

  it("refuses paying more than an invoice owes, more than the payment has, or another customer's invoice", async () => {
    const c = await newCustomer();
    const other = await newCustomer();
    const a = (await invoiceFor(c.id, 300)).invoice;
    const x = (await invoiceFor(other.id, 300)).invoice;
    const base = { customerId: c.id, method: "ach", receivedOn: "2026-11-01" };
    await refused(
      send("POST", "/v1/payments", {
        ...base,
        amount: 400,
        applications: [{ invoiceId: a.id, amount: 301 }],
      }),
      409,
      "invoice-overpaid",
    );
    await refused(
      send("POST", "/v1/payments", {
        ...base,
        amount: 100,
        applications: [{ invoiceId: a.id, amount: 200 }],
      }),
      409,
      "payment-overapplied",
    );
    await refused(
      send("POST", "/v1/payments", {
        ...base,
        amount: 300,
        applications: [{ invoiceId: x.id, amount: 300 }],
      }),
      409,
      "payment-customer-mismatch",
    );
    await refused(
      send("POST", "/v1/payments", {
        ...base,
        amount: 100,
        adjustments: [{ invoiceId: a.id, kind: "write_off", reason: "other", amount: 5 }],
      }),
      400,
      "validation",
    );
    // Nothing was written by the refusals.
    const listed = await ok(send("GET", `/v1/payments?customerId=${c.id}&includeVoid=true`));
    expect(listed.items).toEqual([]);
    expect(await getInvoice(a.id)).toMatchObject({ status: "issued", balance: 300 });
  });

  it("applies credit later, takes one application off, refunds what is left", async () => {
    const c = await newCustomer();
    const a = (await invoiceFor(c.id, 800)).invoice;
    const pay = await ok(
      send("POST", "/v1/payments", {
        customerId: c.id,
        method: "wire",
        receivedOn: "2026-11-10",
        amount: 1000,
      }),
      201,
    );
    expect(pay.unapplied).toBe(1000);
    const partial = await ok(
      send("POST", `/v1/payments/${pay.id}/applications`, {
        applications: [{ invoiceId: a.id, amount: 300 }],
      }),
    );
    expect(partial.unapplied).toBe(700);
    expect(await getInvoice(a.id)).toMatchObject({ status: "partial", balance: 500 });
    const firstApplied = (partial.applications as Array<{ appliedOn: string }>)[0];
    expect((firstApplied?.appliedOn ?? "") >= "2026-11-10").toBe(true);
    await refused(
      send("POST", `/v1/payments/${pay.id}/applications`, {
        applications: [{ invoiceId: a.id, amount: 1, appliedOn: "2026-11-09" }],
      }),
      400,
      "validation",
    );
    // A partial invoice can't be voided while money is on it.
    await refused(send("POST", `/v1/invoices/${a.id}/void`, { reason: "x" }), 409, "invoice-paid");

    const appId = (partial.applications as Rec[])[0]?.id;
    const back = await ok(
      send("POST", `/v1/payments/${pay.id}/applications/${appId}/reverse`, { reason: "wrong" }),
    );
    expect(back.unapplied).toBe(1000);
    expect((back.applications as Rec[])[0]?.reversed).toMatchObject({ reason: "wrong" });
    expect(await getInvoice(a.id)).toMatchObject({ status: "issued", balance: 800 });

    await refused(
      send("POST", `/v1/payments/${pay.id}/refunds`, { amount: 1000.01, refundedOn: "2026-11-12" }),
      409,
      "payment-overapplied",
    );
    const refunded = await ok(
      send("POST", `/v1/payments/${pay.id}/refunds`, { amount: 200, refundedOn: "2026-11-12" }),
    );
    expect(refunded.unapplied).toBe(800);
    await refused(send("POST", `/v1/payments/${pay.id}/void`, { reason: "x" }), 409, "payment-refunded");
    const refundId = (refunded.refunds as Rec[])[0]?.id;
    const unrefunded = await ok(send("POST", `/v1/payments/${pay.id}/refunds/${refundId}/reverse`));
    expect(unrefunded.unapplied).toBe(1000);

    const withCredit = await ok(send("GET", `/v1/payments?customerId=${c.id}&unapplied=true`));
    expect((withCredit.items as Rec[]).map((p) => p.id)).toEqual([pay.id]);
  });

  it("keeps the one-invoice shortcut: pay in full, correct the date, take it off", async () => {
    const c = await newCustomer();
    const a = (await invoiceFor(c.id, 640)).invoice;
    const paid = await ok(send("PUT", `/v1/invoices/${a.id}/payment`, { paidOn: "2026-11-20" }));
    expect(paid).toMatchObject({ status: "paid", balance: 0, payment: { paidOn: "2026-11-20" } });
    const again = await ok(send("PUT", `/v1/invoices/${a.id}/payment`, { paidOn: "2026-11-21" }));
    expect(again).toMatchObject({ status: "paid", payment: { paidOn: "2026-11-21" } });
    const pays = await ok(send("GET", `/v1/payments?customerId=${c.id}&includeVoid=true`));
    const items = pays.items as Rec[];
    // The first shortcut was taken off (and voided) when the date changed.
    expect(items.map((p) => [p.shortcut, p.voided !== null])).toEqual([
      [true, true],
      [true, false],
    ]);
    const cleared = await ok(send("DELETE", `/v1/invoices/${a.id}/payment`));
    expect(cleared).toMatchObject({ status: "issued", balance: 640, payment: null });
    // Both shortcut payments are void, so no credit is left behind.
    const acct = await ok(send("GET", `/v1/customers/${c.id}/account`));
    expect(acct.credit).toBe(0);

    // An invoice paid by a recorded payment refuses the shortcut's date change.
    await ok(
      send("POST", "/v1/payments", {
        customerId: c.id,
        method: "check",
        receivedOn: "2026-11-25",
        amount: 640,
        applications: [{ invoiceId: a.id, amount: 640 }],
      }),
      201,
    );
    await refused(send("PUT", `/v1/invoices/${a.id}/payment`, { paidOn: "2026-11-26" }), 409, "invoice-paid");
    // The shortcut can't take a recorded payment off either: that needs receivables.
    await refused(send("DELETE", `/v1/invoices/${a.id}/payment`), 409, "invoice-paid");
    // Nor date a payment before the invoice.
    const b = (await invoiceFor(c.id, 10)).invoice;
    await refused(send("PUT", `/v1/invoices/${b.id}/payment`, { paidOn: "2026-09-30" }), 400, "validation");
  });

  it("is read with revenue-settlements:read and written with :write only", async () => {
    await refused(send("GET", "/v1/payments", undefined, dispatcher), 403, "insufficient_scope");
    await refused(send("GET", "/v1/receivables/aging", undefined, dispatcher), 403, "insufficient_scope");
  });
});

describe("adjustments and collections", () => {
  it("writes off, reverses, and logs collection notes", async () => {
    const c = await newCustomer();
    const a = (await invoiceFor(c.id, 200)).invoice;
    const adj = await ok(
      send("POST", `/v1/invoices/${a.id}/adjustments`, {
        kind: "bad_debt",
        reason: "other",
        note: "Broker out of business",
        amount: 200,
        adjustedOn: "2026-12-01",
      }),
      201,
    );
    expect(await getInvoice(a.id)).toMatchObject({ status: "paid", balance: 0, amountAdjusted: 200 });
    await refused(
      send("POST", `/v1/invoices/${a.id}/adjustments`, {
        kind: "discount",
        reason: "quick_pay_discount",
        amount: 1,
      }),
      409,
      "invoice-overpaid",
    );
    const money = await ok(
      send("POST", `/v1/invoices/${a.id}/adjustments/${adj.id}/reverse`, { reason: "Paid after all" }),
    );
    expect((money.adjustments as Rec[])[0]?.reversed).toMatchObject({ reason: "Paid after all" });
    expect(await getInvoice(a.id)).toMatchObject({ status: "issued", balance: 200 });

    await ok(
      send("POST", `/v1/invoices/${a.id}/collection-notes`, {
        note: "Called AP, promised Friday",
        contact: "Dana in AP",
        promisedOn: "2026-12-05",
      }),
      201,
    );
    const notes = await ok(send("GET", `/v1/invoices/${a.id}/collection-notes`));
    expect(notes.items).toMatchObject([{ note: "Called AP, promised Friday", promisedOn: "2026-12-05" }]);

    // The promised day has passed with money owed: the daily scan says so, once.
    expect(await scanReceivables(t.db, new Date("2026-12-21T18:00:00Z"), 0)).toBeGreaterThan(0);
    const raised = (await t.db.select().from(job).where(eq(job.kind, "notifications.fanout"))).map(
      (j) => j.payload as { type?: string; data?: { invoiceId?: string; reason?: string } },
    );
    expect(
      raised.some(
        (p) =>
          p.type === "receivables.follow_up" &&
          p.data?.invoiceId === a.id &&
          p.data?.reason === "promise_broken",
      ),
    ).toBe(true);
    expect(await scanReceivables(t.db, new Date("2026-12-21T19:00:00Z"), 0)).toBe(0);
  });
});

describe("aging, matching, statements", () => {
  it("ages what was owed as of a day, and later money doesn't change a past day", async () => {
    const c = await newCustomer();
    const a = (await invoiceFor(c.id, 100)).invoice; // dated 2026-10-01, due 2026-10-31
    const asOf = (day: string) =>
      ok(send("GET", `/v1/receivables/aging?asOf=${day}&customerId=${c.id}&detail=true`));
    expect((await asOf("2026-09-30")).customers).toEqual([]);
    const nov = await asOf("2026-11-15");
    expect(nov.customers).toMatchObject([{ customerId: c.id, buckets: { days1to30: 100 }, total: 100 }]);
    await ok(
      send("POST", "/v1/payments", {
        customerId: c.id,
        method: "check",
        receivedOn: "2026-12-01",
        amount: 100,
        applications: [{ invoiceId: a.id, amount: 100 }],
      }),
      201,
    );
    expect((await asOf("2026-11-15")).customers).toMatchObject([{ total: 100 }]);
    expect((await asOf("2026-12-01")).customers).toEqual([]);
    const byInvoice = await ok(
      send("GET", `/v1/receivables/aging?asOf=2026-11-15&basis=invoice&customerId=${c.id}`),
    );
    expect(byInvoice.customers).toMatchObject([{ buckets: { days31to60: 100 } }]);
  });

  it("matches a remittance by invoice number, load number and customer reference", async () => {
    const c = await newCustomer();
    const { invoice: a } = await invoiceFor(c.id, 1200);
    const { load: l2, invoice: b } = await invoiceFor(c.id, 900, { customerRef: "PO-77812" });
    const csv = [
      "Reference,Amount",
      `"${String(a.invoiceNumber).toLowerCase().replaceAll("-", " ")}",1200.00`,
      "po77812,$850.00",
      `${l2.loadNumber},`,
      "NOPE-1,10",
    ].join("\n");
    const res = await ok(send("POST", "/v1/payments/match", { customerId: c.id, csv }));
    const items = res.items as Array<{
      matches: Array<{ invoiceId: string; matchedOn: string }>;
      suggestion: Rec;
    }>;
    expect(items).toHaveLength(4);
    expect(items[0]?.suggestion).toMatchObject({ kind: "pay", invoiceId: a.id, amount: 1200 });
    expect(items[0]?.matches[0]?.matchedOn).toBe("invoiceNumber");
    expect(items[1]?.suggestion).toMatchObject({ kind: "short_pay", invoiceId: b.id, shortBy: 50 });
    expect(items[1]?.matches[0]?.matchedOn).toBe("customerRef");
    expect(items[2]?.suggestion).toMatchObject({ kind: "pay", invoiceId: b.id, amount: 900 });
    expect(items[3]?.suggestion).toEqual({ kind: "none" });
  });

  it("makes a statement PDF and keeps it", async () => {
    const c = await newCustomer();
    await invoiceFor(c.id, 75.5);
    const st = await ok(send("POST", `/v1/customers/${c.id}/statements`, { asOf: "2026-11-30" }), 201);
    expect(st).toMatchObject({ customerId: c.id, asOf: "2026-11-30", recipients: [] });
    const pdf = await send("GET", st.pdf as string);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(new TextDecoder().decode((await pdf.arrayBuffer()).slice(0, 5))).toBe("%PDF-");
    const listed = await ok(send("GET", `/v1/customers/${c.id}/statements`));
    expect((listed.items as Rec[]).map((s) => s.id)).toEqual([st.id]);
    await refused(send("POST", `/v1/customers/${c.id}/statements`, { send: true }), 409, "email-unavailable");
  });

  it("reports short pays by reason", async () => {
    const c = await newCustomer();
    const a = (await invoiceFor(c.id, 500)).invoice;
    await ok(
      send("POST", `/v1/invoices/${a.id}/adjustments`, {
        kind: "short_pay",
        reason: "lumper_not_reimbursed",
        amount: 85,
        adjustedOn: "2026-12-02",
      }),
      201,
    );
    const r = await ok(
      send("GET", `/v1/receivables/short-pays?from=2026-12-01&to=2026-12-31&customerId=${c.id}`),
    );
    expect(r).toMatchObject({
      byReason: [{ reason: "lumper_not_reimbursed", count: 1, amount: 85 }],
      total: { count: 1, amount: 85 },
    });
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/payments");
  await expectPages(t.app, owner, "/v1/payments?unapplied=true", 0);
});
