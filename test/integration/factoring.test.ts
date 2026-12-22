import { inflateSync } from "node:zlib";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailMessage, invoiceDelivery, job } from "../../src/db/schema/index.js";
import { scanFactoring } from "../../src/factoring/scan.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Factoring: factors, customers' factoring and notices, assigned invoices,
// schedules and the factor ledger (decisions FC1 to FC8,
// docs/STATE_MACHINES.md section 43).

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;

beforeAll(async () => {
  t = await testApp({ EMAIL_PROVIDER: "log", EMAIL_FROM: "billing@olliefms.example" });
  await createUser(t, { username: "fc-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "fc-dispatch", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "fc-owner")).headers;
  dispatcher = (await accessTokenFor(t, "fc-dispatch")).headers;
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
  const body = (await r.json()) as { type: string };
  expect(body.type).toBe(`${PROBLEM}${slug}`);
  return body as Record<string, unknown>;
}

let n = 0;
const newFactor = (extra: Record<string, unknown> = {}) =>
  ok(
    send("POST", "/v1/factors", {
      name: `Factor ${++n}`,
      remitTo: {
        name: `Factor ${n} Lockbox`,
        line1: "PO Box 610028",
        city: "Dallas",
        state: "TX",
        postalCode: "75261",
      },
      email: `schedules${n}@factor.example`,
      advanceRate: 90,
      feePercent: 3,
      reservePercent: 7,
      recourseDays: 90,
      ...extra,
    }),
    201,
  );
const newCustomer = () =>
  ok(send("POST", "/v1/customers", { name: `FC broker ${++n}`, paymentTermsDays: 30 }), 201);
async function invoiceFor(customerId: string, amount: number) {
  const l = await ok(
    send("POST", "/v1/loads", {
      customerId,
      kind: "administrative",
      rateItems: [{ type: "other", description: "Guarantee", amount }],
    }),
    201,
  );
  return ok(send("POST", "/v1/invoices", { loadId: l.id, invoicedOn: "2026-10-01" }), 201);
}
const pdfText = async (path: string) => {
  const r = await send("GET", path);
  expect(r.status).toBe(200);
  // The page text: each content stream inflated, its hex strings decoded.
  const raw = Buffer.from(await r.arrayBuffer());
  let out = "";
  const latin = raw.toString("latin1");
  for (const m of latin.matchAll(/stream\r?\n/g)) {
    const start = (m.index ?? 0) + m[0].length;
    const end = latin.indexOf("endstream", start);
    try {
      const body = inflateSync(raw.subarray(start, end)).toString("latin1");
      out += body.replace(/<([0-9A-Fa-f]+)>/g, (_, hex: string) =>
        Buffer.from(hex, "hex").toString("latin1"),
      );
    } catch {
      // Not a deflated stream (an image, say).
    }
  }
  return out;
};

describe("factors and assignment", () => {
  it("assigns a factored customer's invoices to the factor, prints its remit-to and holds them for a schedule", async () => {
    const f = await newFactor({ isDefault: true });
    expect(f).toMatchObject({ isDefault: true, advanceRate: 90, recourseDays: 90, sends: "carrier_sends" });
    // A second default takes it over.
    const g = await newFactor({ isDefault: true });
    expect(await ok(send("GET", `/v1/factors/${f.id}`))).toMatchObject({ isDefault: false });
    await refused(send("POST", "/v1/factors", { ...f, id: undefined }), 400, "validation");
    await refused(
      send("POST", "/v1/factors", {
        name: (g.name as string).toUpperCase(),
        remitTo: { line1: "1 Main", city: "Austin", state: "TX" },
        advanceRate: 90,
        feePercent: 2,
        reservePercent: 8,
      }),
      409,
      "name-taken",
    );

    const c = await newCustomer();
    const direct = await invoiceFor(c.id, 800);
    expect(direct.factorId).toBeNull();
    // Factored with the default factor (g).
    const setting = await ok(send("PUT", `/v1/customers/${c.id}/factoring`, { mode: "factored" }));
    expect(setting).toMatchObject({ mode: "factored", factorId: null, notices: [] });
    const inv = await invoiceFor(c.id, 1000);
    expect(inv.factorId).toBe(g.id);
    const text = await pdfText(`/v1/invoices/${inv.id}/pdf`);
    expect(text).toContain("NOTICE OF ASSIGNMENT");

    const fc = await ok(send("GET", `/v1/invoices/${inv.id}/factoring`));
    expect(fc).toMatchObject({
      factor: { id: g.id },
      notice: null,
      noticeAcknowledged: false,
      schedule: null,
    });

    // A notice sent and acknowledged.
    const withNotice = await ok(
      send("PUT", `/v1/customers/${c.id}/factoring/notices/${g.id}`, {
        sentOn: "2026-09-01",
        acknowledgedOn: "2026-09-03",
      }),
    );
    expect(withNotice.notices).toMatchObject([
      { factorId: g.id, sentOn: "2026-09-01", acknowledgedOn: "2026-09-03" },
    ]);
    await refused(
      send("PUT", `/v1/customers/${c.id}/factoring/notices/${g.id}`, { acknowledgedOn: "2026-08-01" }),
      400,
      "validation",
    );
    expect(await ok(send("GET", `/v1/invoices/${inv.id}/factoring`))).toMatchObject({
      noticeAcknowledged: true,
    });

    // Sending it to the customer by itself needs a named method.
    await refused(send("POST", `/v1/invoices/${inv.id}/send`, {}), 409, "delivery-by-schedule");

    // The earlier invoice is assigned by hand, then taken back.
    expect(await ok(send("PUT", `/v1/invoices/${direct.id}/factoring`, { factorId: f.id }))).toMatchObject({
      factor: { id: f.id },
    });
    expect(await ok(send("PUT", `/v1/invoices/${direct.id}/factoring`, { factorId: null }))).toMatchObject({
      factor: null,
    });
    expect(await pdfText(`/v1/invoices/${direct.id}/pdf`)).not.toContain("NOTICE OF ASSIGNMENT");

    // Other modes take no factor.
    await refused(
      send("PUT", `/v1/customers/${c.id}/factoring`, { mode: "no_buy", factorId: f.id }),
      400,
      "validation",
    );
    // Factoring is billing's: a dispatcher is refused.
    await refused(send("GET", "/v1/factors", undefined, dispatcher), 403, "insufficient_scope");
  });
});

describe("schedules and the ledger", () => {
  it("submits a schedule by email, takes a rejection, funds it to the cent and keeps the ledger", async () => {
    const f = await newFactor();
    const c = await newCustomer();
    await ok(send("PUT", `/v1/customers/${c.id}/factoring`, { mode: "factored", factorId: f.id }));
    const a = await invoiceFor(c.id, 1000);
    const b = await invoiceFor(c.id, 500);
    const x = await invoiceFor(c.id, 200);
    const plainCustomer = await newCustomer();
    const plain = await invoiceFor(plainCustomer.id, 300);

    // Only the factor's invoices go on its schedule.
    await refused(
      send("POST", "/v1/factoring/schedules", { factorId: f.id, invoiceIds: [plain.id] }),
      409,
      "invoice-not-factored",
    );
    const s = await ok(
      send("POST", "/v1/factoring/schedules", { factorId: f.id, invoiceIds: [a.id, b.id] }),
      201,
    );
    expect(s).toMatchObject({ number: 1, status: "draft", total: 1500, submitted: null, pdf: null });
    // One live schedule per invoice.
    await refused(
      send("POST", "/v1/factoring/schedules", { factorId: f.id, invoiceIds: [a.id] }),
      409,
      "invoice-on-schedule",
    );
    const s2 = await ok(send("POST", `/v1/factoring/schedules/${s.id}/invoices`, { invoiceIds: [x.id] }));
    expect(s2).toMatchObject({ total: 1700 });
    expect(await ok(send("DELETE", `/v1/factoring/schedules/${s.id}/invoices/${x.id}`))).toMatchObject({
      total: 1500,
    });
    // Funding waits for submission.
    await refused(
      send("POST", `/v1/factoring/schedules/${s.id}/fund`, { fundedOn: "2026-10-03", deposit: 1305 }),
      409,
      "schedule-state",
    );

    const submitted = await ok(send("POST", `/v1/factoring/schedules/${s.id}/submit`, { method: "email" }));
    expect(submitted).toMatchObject({ status: "submitted", submitted: { method: "email" } });
    expect(await pdfText(`/v1/factoring/schedules/${s.id}/pdf`)).toContain("SCHEDULE OF ACCOUNTS");
    const mails = await t.db.select().from(emailMessage).where(eq(emailMessage.purpose, "factoring"));
    expect(mails.filter((m) => m.toAddress === f.email)).toHaveLength(1);
    const deliveries = await t.db
      .select()
      .from(invoiceDelivery)
      .where(and(eq(invoiceDelivery.invoiceId, a.id), eq(invoiceDelivery.method, "factoring")));
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.recipients).toEqual([f.email]);
    await refused(
      send("POST", `/v1/factoring/schedules/${s.id}/invoices`, { invoiceIds: [x.id] }),
      409,
      "schedule-state",
    );
    // The archive waits for the schedule.
    await refused(send("POST", `/v1/factors/${f.id}/archive`), 409, "factor-in-use");

    // The factor declines b: it is collected directly again.
    const afterReject = await ok(
      send("POST", `/v1/factoring/schedules/${s.id}/invoices/${b.id}/reject`, { reason: "debtor credit" }),
    );
    expect(afterReject).toMatchObject({ total: 1000 });
    expect(await ok(send("GET", `/v1/invoices/${b.id}`))).toMatchObject({ factorId: null });

    // a: 1000 at 90% after the fee, 3% fee, 7% reserve: 930 - 30 - 5 wire = 895.
    const mismatch = await refused(
      send("POST", `/v1/factoring/schedules/${s.id}/fund`, {
        fundedOn: "2026-10-03",
        deposit: 865,
        otherFees: 5,
      }),
      409,
      "funding-mismatch",
    );
    expect(mismatch.expected).toBe(895);
    expect(mismatch.lines).toEqual([{ invoiceId: a.id, advance: 930, fee: 30, reserve: 70 }]);
    const funded = await ok(
      send("POST", `/v1/factoring/schedules/${s.id}/fund`, {
        fundedOn: "2026-10-03",
        deposit: 895,
        otherFees: 5,
      }),
    );
    expect(funded).toMatchObject({ status: "funded", funded: { on: "2026-10-03", deposit: 895 } });
    const ledger = await ok(send("GET", `/v1/factors/${f.id}/ledger`));
    expect((ledger.items as Rec[]).map((e) => [e.kind, e.amount])).toEqual([
      ["advance", 930],
      ["fee", 30],
      ["reserve_held", 70],
      ["other_fee", 5],
    ]);
    expect(await ok(send("GET", `/v1/invoices/${a.id}/factoring`))).toMatchObject({
      schedule: { status: "funded" },
      fundedOn: "2026-10-03",
      recourseOn: "2027-01-01",
    });

    // The debtor pays the factor; the fleet records it and the reserve comes back.
    await ok(
      send("POST", "/v1/payments", {
        customerId: c.id,
        method: "paid_to_factor",
        receivedOn: "2026-10-20",
        amount: 1000,
        applications: [{ invoiceId: a.id, amount: 1000 }],
      }),
      201,
    );
    expect(await ok(send("GET", `/v1/invoices/${a.id}`))).toMatchObject({ status: "paid", balance: 0 });
    const release = await ok(
      send("POST", `/v1/factors/${f.id}/entries`, {
        kind: "reserve_release",
        amount: 70,
        entryOn: "2026-10-25",
        invoiceId: a.id,
      }),
      201,
    );
    const summary = await ok(send("GET", `/v1/factors/${f.id}/summary`));
    expect(summary).toMatchObject({
      factored: 1000,
      advanced: 930,
      fees: 30,
      otherFees: 5,
      reserveHeld: 0,
      costPercent: 3.5,
    });

    // A mistaken entry is reversed once; a reversal is not reversed.
    const rev = await ok(
      send("POST", `/v1/factors/${f.id}/entries/${release.id}/reverse`, { entryOn: "2026-10-26" }),
    );
    expect(rev).toMatchObject({ kind: "reserve_release", signedAmount: -70, reversesId: release.id });
    expect(
      await ok(send("POST", `/v1/factors/${f.id}/entries/${release.id}/reverse`, { entryOn: "2026-10-27" })),
    ).toMatchObject({ id: rev.id });
    await refused(
      send("POST", `/v1/factors/${f.id}/entries/${rev.id}/reverse`, { entryOn: "2026-10-27" }),
      409,
      "entry-reversal",
    );
    expect(await ok(send("GET", `/v1/factors/${f.id}/summary`))).toMatchObject({ reserveHeld: 70 });

    // Funded, nothing open, but a customer is still factored with it.
    await refused(send("POST", `/v1/factors/${f.id}/archive`), 409, "factor-in-use");
    await ok(send("PUT", `/v1/customers/${c.id}/factoring`, { mode: "direct" }));
    // Funded, nothing open: it may be archived now.
    expect(await ok(send("POST", `/v1/factors/${f.id}/archive`))).toMatchObject({
      archivedAt: expect.any(String),
    });
  });

  it("reads an advance quoted before or after the fee, and keeps it before", async () => {
    const cases = [
      // terms, a line given, the deposit, the advance kept, on (1000)
      [{ reservePercent: 10 }, undefined, 870, 900],
      [{ advanceRate: 93 }, undefined, 900, 930],
      [{}, { advance: 900, fee: 30, reserve: 70 }, 900, 930],
      [{}, { advance: 930, fee: 30, reserve: 70 }, 900, 930],
      [{}, { advance: 900, fee: 30, reserve: 100 }, 870, 900],
      [{}, { advance: 800, fee: 30, reserve: 70 }, 770, 800],
      // No reserve recorded: the deposit tells.
      [{ reservePercent: 0 }, undefined, 900, 930],
      [{ reservePercent: 0 }, undefined, 870, 900],
      // The factor's terms say how its advance is meant, whatever the line's reserve.
      [{ reservePercent: 10 }, { reserve: 70 }, 870, 900],
      // Rounded one by one, the three come to a cent over, or under.
      [{}, undefined, 900.23, 930.24, 1000.25],
      [{}, { advance: 900.23, fee: 30.01, reserve: 70.02 }, 900.23, 930.24, 1000.25],
      [{ advanceRate: 97, reservePercent: 0 }, undefined, 970.49, 1000.5, 1000.5],
    ] as const;
    for (const [terms, line, deposit, advance, amount = 1000] of cases) {
      const f = await newFactor(terms);
      const c = await newCustomer();
      await ok(send("PUT", `/v1/customers/${c.id}/factoring`, { mode: "factored", factorId: f.id }));
      const a = await invoiceFor(c.id, amount);
      const s = await ok(
        send("POST", "/v1/factoring/schedules", { factorId: f.id, invoiceIds: [a.id] }),
        201,
      );
      await ok(send("POST", `/v1/factoring/schedules/${s.id}/submit`, { method: "portal" }));
      // A deposit neither reading comes to is refused.
      await refused(
        send("POST", `/v1/factoring/schedules/${s.id}/fund`, {
          fundedOn: "2026-10-03",
          deposit: deposit - 10,
          ...(line ? { lines: [{ invoiceId: a.id, ...line }] } : {}),
        }),
        409,
        "funding-mismatch",
      );
      await ok(
        send("POST", `/v1/factoring/schedules/${s.id}/fund`, {
          fundedOn: "2026-10-03",
          deposit,
          ...(line ? { lines: [{ invoiceId: a.id, ...line }] } : {}),
        }),
      );
      const ledger = await ok(send("GET", `/v1/factors/${f.id}/ledger`));
      const items = ledger.items as Rec[];
      expect(items.find((e) => e.kind === "advance")?.amount).toBe(advance);
      const held = (items.find((e) => e.kind === "reserve_held")?.amount as number | undefined) ?? 0;
      if (amount !== 1000) expect(advance + held).toBeCloseTo(amount, 5);
    }
  });

  it("warns before recourse, and a chargeback ends the assignment", async () => {
    const f = await newFactor({ recourseDays: 30 });
    const c = await newCustomer();
    await ok(send("PUT", `/v1/customers/${c.id}/factoring`, { mode: "factored", factorId: f.id }));
    const a = await invoiceFor(c.id, 400);
    const s = await ok(send("POST", "/v1/factoring/schedules", { factorId: f.id, invoiceIds: [a.id] }), 201);
    await ok(send("POST", `/v1/factoring/schedules/${s.id}/submit`, { method: "portal", reference: "B-77" }));
    // 400: 372 - 12 = 360.
    await ok(send("POST", `/v1/factoring/schedules/${s.id}/fund`, { fundedOn: "2026-11-01", deposit: 360 }));

    const recourse = async () =>
      (await t.db.select().from(job).where(eq(job.kind, "notifications.fanout")))
        .map((j) => j.payload as { type?: string; data?: { invoiceId?: string; stage?: string } })
        .filter((p) => p.type === "factoring.recourse_due" && p.data?.invoiceId === a.id)
        .map((p) => p.data?.stage);
    // Recourse on 2026-12-01: nothing on 2026-11-10, soon on 2026-11-20, past on 2026-12-02.
    await scanFactoring(t.db, new Date("2026-11-10T18:00:00Z"), 0);
    expect(await recourse()).toEqual([]);
    await scanFactoring(t.db, new Date("2026-11-20T18:00:00Z"), 0);
    expect(await recourse()).toEqual(["soon"]);
    expect(await scanFactoring(t.db, new Date("2026-11-20T19:00:00Z"), 0)).toBe(0);
    await scanFactoring(t.db, new Date("2026-12-02T18:00:00Z"), 0);
    expect((await recourse()).sort()).toEqual(["past", "soon"]);

    // The factor charges it back: the fleet collects it again.
    await ok(
      send("POST", `/v1/factors/${f.id}/entries`, {
        kind: "chargeback",
        amount: 360,
        entryOn: "2026-12-03",
        invoiceId: a.id,
      }),
      201,
    );
    expect(await ok(send("GET", `/v1/invoices/${a.id}`))).toMatchObject({ factorId: null, balance: 400 });
    expect(await pdfText(`/v1/invoices/${a.id}/pdf`)).not.toContain("NOTICE OF ASSIGNMENT");
    expect(await ok(send("GET", `/v1/factors/${f.id}/summary`))).toMatchObject({
      chargebacks: 360,
      chargebackPercent: 90,
    });
    // Not this factor's invoice: refused.
    const other = await newFactor();
    await refused(
      send("POST", `/v1/factors/${other.id}/entries`, {
        kind: "chargeback",
        amount: 1,
        entryOn: "2026-12-03",
        invoiceId: a.id,
      }),
      409,
      "invoice-not-factored",
    );
  });

  it("guards a scheduled invoice: no void, checked again at submit, charged back only once bought", async () => {
    const f = await newFactor();
    const c = await newCustomer();
    await ok(send("PUT", `/v1/customers/${c.id}/factoring`, { mode: "factored", factorId: f.id }));
    const a = await invoiceFor(c.id, 600);
    const b = await invoiceFor(c.id, 400);
    const s = await ok(
      send("POST", "/v1/factoring/schedules", { factorId: f.id, invoiceIds: [a.id, b.id] }),
      201,
    );
    await refused(
      send("POST", `/v1/invoices/${a.id}/void`, { reason: "rate fix" }),
      409,
      "invoice-on-schedule",
    );
    // Not bought yet: a chargeback is refused.
    await refused(
      send("POST", `/v1/factors/${f.id}/entries`, {
        kind: "chargeback",
        amount: 1,
        entryOn: "2026-10-05",
        invoiceId: a.id,
      }),
      409,
      "invoice-not-funded",
    );
    // b is paid in part while the schedule is a draft: offered at what it owes.
    await ok(
      send("POST", "/v1/payments", {
        customerId: c.id,
        method: "check",
        receivedOn: "2026-10-04",
        amount: 100,
        applications: [{ invoiceId: b.id, amount: 100 }],
      }),
      201,
    );
    const submitted = await ok(send("POST", `/v1/factoring/schedules/${s.id}/submit`, { method: "portal" }));
    expect(submitted).toMatchObject({ total: 900 });
    // 900: 837 advance - 27 fee = 810.
    await ok(send("POST", `/v1/factoring/schedules/${s.id}/fund`, { fundedOn: "2026-10-06", deposit: 810 }));
    await refused(
      send("POST", `/v1/invoices/${a.id}/void`, { reason: "rate fix" }),
      409,
      "invoice-on-schedule",
    );
    // A chargeback entered by mistake, reversed, and the invoice assigned back.
    const cb = await ok(
      send("POST", `/v1/factors/${f.id}/entries`, {
        kind: "chargeback",
        amount: 540,
        entryOn: "2026-12-10",
        invoiceId: a.id,
      }),
      201,
    );
    expect(await ok(send("GET", `/v1/invoices/${a.id}`))).toMatchObject({ factorId: null });
    await ok(send("POST", `/v1/factors/${f.id}/entries/${cb.id}/reverse`, { entryOn: "2026-12-10" }));
    expect(await ok(send("PUT", `/v1/invoices/${a.id}/factoring`, { factorId: f.id }))).toMatchObject({
      factor: { id: f.id },
    });
    const other = await newFactor();
    await refused(
      send("PUT", `/v1/invoices/${a.id}/factoring`, { factorId: other.id }),
      409,
      "invoice-on-schedule",
    );
    // Repurchased for real: now it can be voided.
    await ok(
      send("POST", `/v1/factors/${f.id}/entries`, {
        kind: "repurchase",
        amount: 540,
        entryOn: "2026-12-11",
        invoiceId: a.id,
      }),
      201,
    );
    expect(await ok(send("POST", `/v1/invoices/${a.id}/void`, { reason: "rate fix" }))).toMatchObject({
      status: "void",
    });
  });
});
