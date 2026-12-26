import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { events } from "../../src/db/schema/index.js";
import { addDays } from "../../src/invoices/store.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;
let readOnly: H; // loads:read and customers:read, no rates:read
let driverUser: H;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "inv-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "inv-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "inv-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "inv-owner")).headers;
  dispatcher = (await accessTokenFor(t, "inv-dispatcher")).headers;
  readOnly = (await accessTokenFor(t, "inv-owner", [SCOPE.loadsRead, SCOPE.customersRead])).headers;
  driverUser = (await accessTokenFor(t, "inv-driver")).headers;
});
afterAll(async () => {
  await t?.stop();
});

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
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

let n = 0;
const newCustomer = (extra: Record<string, unknown> = {}) =>
  ok(send(owner, "POST", "/v1/customers", { name: `Broker ${++n}`, ...extra }), 201);

// An administrative load: invoiceable while open, so these tests need no trips.
const billable = (customerId: string, amount = 1500) =>
  ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      kind: "administrative",
      rateItems: [
        { type: "other", description: "Weekly guarantee", amount },
        { type: "detention", amount: 75.5 },
      ],
    }),
    201,
  );

const issue = (h: H, loadId: string, body: Record<string, unknown> = {}) =>
  send(h, "POST", "/v1/invoices", { loadId, ...body });

describe("customer billing terms", () => {
  it("keeps payment terms, credit limit, MC and DOT numbers and invoice emails", async () => {
    const c = await newCustomer({
      paymentTermsDays: 30,
      creditLimit: 25000,
      mcNumber: "MC-123456",
      dotNumber: "USDOT 7654321".replace("USDOT ", "DOT "),
      invoiceEmails: ["AP@Broker.example", "ap@broker.example", "billing@broker.example"],
    });
    expect(c).toMatchObject({
      paymentTermsDays: 30,
      creditLimit: 25000,
      mcNumber: "123456",
      dotNumber: "7654321",
      invoiceEmails: ["ap@broker.example", "billing@broker.example"],
      creditExposure: { overdue: 0, invoiced: 0, uninvoiced: 0, total: 0, overLimit: false },
    });
    await refused(send(owner, "PATCH", `/v1/customers/${c.id}`, { mcNumber: "MC-12a" }), 400, "validation");
    await refused(
      send(owner, "PATCH", `/v1/customers/${c.id}`, { paymentTermsDays: 400 }),
      400,
      "validation",
    );
    await refused(send(owner, "PATCH", `/v1/customers/${c.id}`, { creditLimit: -1 }), 400, "validation");
    // Only what is named changes.
    const patched = await ok(send(owner, "PATCH", `/v1/customers/${c.id}`, { creditLimit: null }));
    expect(patched).toMatchObject({ creditLimit: null, paymentTermsDays: 30, mcNumber: "123456" });
    const [last] = (
      await t.db.select().from(events).where(eq(events.entityId, c.id)).orderBy(asc(events.id))
    ).slice(-1);
    expect(last?.payload).toMatchObject({ changed: ["creditLimit"], after: { creditLimit: null } });
    expect(
      (last?.payload as { before?: { creditLimit?: unknown } } | undefined)?.before?.creditLimit,
    ).not.toBeNull();
  });

  it("shows credit exposure only with rates:read, and never enforces the limit", async () => {
    const c = await newCustomer({ creditLimit: 1000, paymentTermsDays: 0 });
    const a = await billable(c.id, 900); // 975.50
    await billable(c.id, 500); // 575.50, not invoiced
    await ok(issue(owner, a.id, { invoicedOn: "2026-01-02" }), 201);
    const seen = await ok(send(dispatcher, "GET", `/v1/customers/${c.id}`));
    expect(seen.creditExposure).toEqual({
      overdue: 975.5,
      invoiced: 0,
      uninvoiced: 575.5,
      total: 1551,
      overLimit: true,
    });
    const masked = await ok(send(readOnly, "GET", `/v1/customers/${c.id}`));
    expect(masked).not.toHaveProperty("creditExposure");
    expect(masked.creditLimit).toBe(1000);
    const listed = await ok(
      send(dispatcher, "GET", `/v1/customers?q=${encodeURIComponent(c.name as string)}`),
    );
    expect((listed.items as Rec[])[0]?.creditExposure).toMatchObject({ total: 1551 });
  });
});

describe("invoices", () => {
  it("issues an invoice with the due date from terms and a frozen bill-to and lines", async () => {
    const c = await newCustomer({
      paymentTermsDays: 30,
      mcNumber: "998877",
      invoiceEmails: ["ap@carrier.example"],
      billingAddress: { line1: "1 Billing Way", city: "Memphis", state: "TN" },
    });
    const l = await billable(c.id);
    const inv = await ok(issue(dispatcher, l.id, { invoicedOn: "2026-12-06", notes: "Thanks" }), 201);
    expect(inv).toMatchObject({
      status: "issued",
      overdue: false,
      load: { id: l.id, loadNumber: l.loadNumber },
      customerId: c.id,
      invoicedOn: "2026-12-06",
      dueOn: "2027-01-05",
      paymentTermsDays: 30,
      billTo: {
        name: c.name,
        address: { line1: "1 Billing Way", city: "Memphis", state: "TN" },
        emails: ["ap@carrier.example"],
        mcNumber: "998877",
      },
      lines: [
        { type: "other", description: "Weekly guarantee", amount: 1500 },
        { type: "detention", description: null, amount: 75.5 },
      ],
      total: 1575.5,
      notes: "Thanks",
      payment: null,
      voided: null,
    });
    expect(inv.invoiceNumber).toMatch(/^INV-\d{4}-\d{4}$/);
    // Changing the customer later leaves the invoice as it went out.
    await ok(
      send(owner, "PATCH", `/v1/customers/${c.id}`, {
        name: `${c.name} LLC`,
        invoiceEmails: [],
        paymentTermsDays: 15,
      }),
    );
    const again = await ok(send(owner, "GET", `/v1/invoices/${inv.id}`));
    expect(again.billTo).toMatchObject({ name: c.name, emails: ["ap@carrier.example"] });
    expect(again.dueOn).toBe("2027-01-05");
    // Lines and total are revenue.
    const masked = await ok(send(readOnly, "GET", `/v1/invoices/${inv.id}`));
    expect(masked).not.toHaveProperty("lines");
    expect(masked).not.toHaveProperty("total");
    expect(masked.invoiceNumber).toBe(inv.invoiceNumber);
    expect((await send(driverUser, "GET", `/v1/invoices/${inv.id}`)).status).toBe(403);
  });

  it("keeps numbers unique for ever, voided invoices included", async () => {
    const c = await newCustomer();
    const first = await billable(c.id);
    const inv = await ok(issue(owner, first.id, { invoiceNumber: "OB-1001" }), 201);
    const second = await billable(c.id);
    await refused(issue(owner, second.id, { invoiceNumber: "ob-1001" }), 409, "invoice-number-taken");
    await ok(send(owner, "POST", `/v1/invoices/${inv.id}/void`, { reason: "Wrong amount" }));
    await refused(issue(owner, second.id, { invoiceNumber: "OB-1001" }), 409, "invoice-number-taken");
    const other = await ok(issue(owner, second.id, { invoiceNumber: "OB-1002" }), 201);
    await refused(
      send(owner, "PATCH", `/v1/invoices/${other.id}`, { invoiceNumber: "OB-1001" }),
      409,
      "invoice-number-taken",
    );
  });

  it("corrects only what is named, and refuses a due date before the invoice date", async () => {
    const c = await newCustomer({ paymentTermsDays: 10 });
    const l = await billable(c.id);
    await refused(issue(owner, l.id, { invoicedOn: "2026-12-06", dueOn: "2026-12-05" }), 400, "validation");
    const inv = await ok(issue(owner, l.id, { invoicedOn: "2026-12-06" }), 201);
    expect(inv.dueOn).toBe("2026-12-16");
    const moved = await ok(send(owner, "PATCH", `/v1/invoices/${inv.id}`, { invoicedOn: "2026-12-07" }));
    expect(moved).toMatchObject({ invoicedOn: "2026-12-07", dueOn: "2026-12-16" });
    await refused(
      send(owner, "PATCH", `/v1/invoices/${inv.id}`, { invoicedOn: "2026-12-20" }),
      400,
      "validation",
    );
    const same = await ok(send(owner, "PATCH", `/v1/invoices/${inv.id}`, { dueOn: "2026-12-16" }));
    expect(same.updatedAt).toBe(moved.updatedAt);
  });

  it("records payment, shows overdue, and refuses voiding a paid invoice", async () => {
    const c = await newCustomer();
    const l = await billable(c.id);
    const inv = await ok(issue(owner, l.id, { invoicedOn: "2026-01-02" }), 201);
    expect(inv).toMatchObject({ dueOn: "2026-01-02", overdue: true });
    const overdue = await ok(send(owner, "GET", `/v1/invoices?overdue=true&customerId=${c.id}`));
    expect((overdue.items as Rec[]).map((r) => r.id)).toEqual([inv.id]);
    const paid = await ok(
      send(dispatcher, "PUT", `/v1/invoices/${inv.id}/payment`, { paidOn: "2026-01-20" }),
    );
    expect(paid).toMatchObject({ status: "paid", overdue: false, payment: { paidOn: "2026-01-20" } });
    expect((await ok(send(owner, "GET", `/v1/loads/${l.id}`))).invoice).toMatchObject({ status: "paid" });
    await refused(send(owner, "POST", `/v1/invoices/${inv.id}/void`, { reason: "x" }), 409, "invoice-paid");
    const byStatus = await ok(send(owner, "GET", `/v1/invoices?status=paid&customerId=${c.id}`));
    expect((byStatus.items as Rec[]).map((r) => r.id)).toEqual([inv.id]);
    const unpaid = await ok(send(owner, "DELETE", `/v1/invoices/${inv.id}/payment`));
    expect(unpaid).toMatchObject({ status: "issued", payment: null });
    const voided = await ok(send(owner, "POST", `/v1/invoices/${inv.id}/void`, { reason: "Rebill" }));
    expect(voided).toMatchObject({ status: "void", overdue: false, voided: { reason: "Rebill" } });
    await refused(
      send(owner, "PUT", `/v1/invoices/${inv.id}/payment`, { paidOn: "2026-01-20" }),
      409,
      "invoice-void",
    );
    await refused(
      send(owner, "PATCH", `/v1/invoices/${inv.id}`, { dueOn: "2026-02-01" }),
      409,
      "invoice-void",
    );
    await ok(send(owner, "PATCH", `/v1/invoices/${inv.id}`, { notes: "Rebilled as the next invoice" }));
    // Voiding twice changes nothing.
    const twice = await ok(send(owner, "POST", `/v1/invoices/${inv.id}/void`, { reason: "Other" }));
    expect(twice.voided).toMatchObject({ reason: "Rebill" });
    await refused(send(owner, "POST", `/v1/invoices/${inv.id}/void`, {}), 400, "validation");
  });

  it("frees the load on void, rebills it with its corrected lines, and keeps the record", async () => {
    const c = await newCustomer();
    const l = await billable(c.id);
    const first = await ok(issue(owner, l.id), 201);
    await ok(send(owner, "POST", `/v1/invoices/${first.id}/void`, { reason: "Missed lumper" }));
    const open = await ok(send(owner, "GET", `/v1/loads/${l.id}`));
    expect(open).toMatchObject({ status: "open", invoice: null });
    await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, {
        rateItems: [
          { type: "other", amount: 1500 },
          { type: "lumper", amount: 120 },
        ],
      }),
    );
    const second = await ok(issue(owner, l.id), 201);
    expect(second.total).toBe(1620);
    expect((await ok(send(owner, "GET", `/v1/invoices/${first.id}`))).total).toBe(1575.5);
    const byLoad = await ok(send(owner, "GET", `/v1/invoices?loadId=${l.id}`));
    expect((byLoad.items as Rec[]).map((r) => [r.id, r.status])).toEqual([
      [first.id, "void"],
      [second.id, "issued"],
    ]);
    // A load that was ever invoiced is kept: its voided invoice names it.
    await ok(send(owner, "POST", `/v1/invoices/${second.id}/void`, { reason: "Customer cancelled" }));
    await refused(send(owner, "DELETE", `/v1/loads/${l.id}`), 409, "load-invoiced");

    const invoiceEvents = (
      await t.db.select().from(events).where(eq(events.entityId, first.id)).orderBy(asc(events.id))
    ).map((e) => [e.type, e.payload]);
    expect(invoiceEvents).toEqual([
      [
        "invoice.created",
        { invoiceNumber: first.invoiceNumber, kind: "standard", loadId: l.id, loadIds: [l.id] },
      ],
      ["invoice.updated", { changed: ["status"], before: { status: "issued" }, after: { status: "void" } }],
    ]);
  });

  it("needs loads:invoice to write and refuses an unknown load", async () => {
    const c = await newCustomer();
    const l = await billable(c.id);
    expect((await issue(readOnly, l.id)).status).toBe(403);
    await refused(issue(owner, "0190a0a0-0000-7000-8000-000000000999"), 404, "not-found");
  });
});

describe("addDays", () => {
  it("counts calendar days across months and leap years", () => {
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-12-06", 30)).toBe("2027-01-05");
    expect(addDays("2026-03-07", 0)).toBe("2026-03-07");
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/invoices");
});
