import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Summary and supplemental invoices (decisions RC2, RC3): one invoice for
// several loads of a customer, and one for revenue lines added to loads after
// they were billed.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Line = {
  id: string;
  type: string;
  amount: number;
  billedOn?: { invoiceId: string; invoiceNumber: string } | null;
};

let t: TestApp;
let owner: H;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "kinds-owner", password: PASSWORD, roles: ["owner"] });
  owner = (await accessTokenFor(t, "kinds-owner")).headers;
});
afterAll(async () => {
  await t?.stop();
});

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

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

let n = 0;
const newCustomer = () =>
  ok(send("POST", "/v1/customers", { name: `Kinds broker ${++n}`, paymentTermsDays: 30 }), 201);
const billable = (customerId: string, amount: number) =>
  ok(
    send("POST", "/v1/loads", {
      customerId,
      kind: "administrative",
      rateItems: [{ type: "other", description: "Guarantee", amount }],
    }),
    201,
  );
const getLoad = (id: string) => ok(send("GET", `/v1/loads/${id}`));
const lines = async (id: string) => (await getLoad(id)).rateItems as Line[];

describe("summary invoices", () => {
  it("bills several loads of one customer on one invoice and frees them all on void", async () => {
    const c = await newCustomer();
    const a = await billable(c.id, 1000);
    const b = await billable(c.id, 250.25);
    const inv = await ok(send("POST", "/v1/invoices", { loadIds: [b.id, a.id] }), 201);
    expect(inv).toMatchObject({
      kind: "summary",
      supplements: null,
      load: { id: b.id },
      loads: [
        { id: b.id, loadNumber: b.loadNumber },
        { id: a.id, loadNumber: a.loadNumber },
      ],
      total: 1250.25,
    });
    const invLines = inv.lines as Array<{ loadId: string; amount: number; rateItemId: string }>;
    expect(invLines.map((l) => [l.loadId, l.amount])).toEqual([
      [b.id, 250.25],
      [a.id, 1000],
    ]);
    for (const l of [a, b]) {
      const now = await getLoad(l.id);
      expect(now).toMatchObject({ status: "invoiced", invoice: { id: inv.id } });
      expect((now.rateItems as Line[])[0]?.billedOn).toEqual({
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
      });
    }
    const listed = await ok(send("GET", `/v1/invoices?loadId=${a.id}`));
    expect((listed.items as Rec[]).map((i) => i.id)).toEqual([inv.id]);
    const pdf = await send("GET", `/v1/invoices/${inv.id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");

    await ok(send("POST", `/v1/invoices/${inv.id}/void`, { reason: "Rebill" }));
    for (const l of [a, b]) {
      const now = await getLoad(l.id);
      expect(now).toMatchObject({ status: "open", invoice: null });
      expect((now.rateItems as Line[])[0]?.billedOn).toBeNull();
    }
  });

  it("refuses mixed customers, invoiced loads, repeats and more than one target", async () => {
    const c1 = await newCustomer();
    const c2 = await newCustomer();
    const a = await billable(c1.id, 100);
    const b = await billable(c2.id, 100);
    const d = await billable(c1.id, 100);
    await refused(send("POST", "/v1/invoices", { loadIds: [a.id, b.id] }), 409, "loads-mixed-customers");
    await ok(send("POST", "/v1/invoices", { loadId: d.id }), 201);
    await refused(send("POST", "/v1/invoices", { loadIds: [a.id, d.id] }), 409, "load-invoiced");
    await refused(send("POST", "/v1/invoices", { loadIds: [a.id, a.id] }), 400, "validation");
    await refused(send("POST", "/v1/invoices", { loadId: a.id, loadIds: [a.id] }), 400, "validation");
    await refused(send("POST", "/v1/invoices", {}), 400, "validation");
    // Nothing was written by the refusals.
    expect(await getLoad(a.id)).toMatchObject({ status: "open", invoice: null });
  });
});

describe("supplemental invoices", () => {
  it("bills charges added after billing, keeps billed lines fixed, and voids in order", async () => {
    const c = await newCustomer();
    const l = await billable(c.id, 1500);
    const original = await ok(send("POST", "/v1/invoices", { loadId: l.id }), 201);
    const [billed] = await lines(l.id);
    if (!billed) throw new Error("no line");

    // Nothing new to bill yet.
    await refused(send("POST", "/v1/invoices", { supplementsId: original.id }), 409, "no-unbilled-lines");
    // A billed line cannot change or go.
    await refused(
      send("PATCH", `/v1/loads/${l.id}`, { rateItems: [{ id: billed.id, amount: 1600 }] }),
      409,
      "load-invoiced",
    );
    await refused(send("PATCH", `/v1/loads/${l.id}`, { rateItems: [] }), 409, "load-invoiced");
    // A new line can be added to the invoiced load, and changed while unbilled.
    await ok(
      send("PATCH", `/v1/loads/${l.id}`, {
        rateItems: [{ id: billed.id }, { type: "detention", description: "2 hours", amount: 100 }],
      }),
    );
    const [, added] = await lines(l.id);
    expect(added?.billedOn).toBeNull();
    await ok(
      send("PATCH", `/v1/loads/${l.id}`, { rateItems: [{ id: billed.id }, { id: added?.id, amount: 150 }] }),
    );

    const supp = await ok(send("POST", "/v1/invoices", { supplementsId: original.id }), 201);
    expect(supp).toMatchObject({
      kind: "supplemental",
      invoiceNumber: `${original.invoiceNumber}-S1`,
      supplements: { id: original.id, invoiceNumber: original.invoiceNumber },
      loads: [{ id: l.id }],
      total: 150,
      status: "issued",
    });
    expect((supp.lines as Array<{ rateItemId: string }>).map((x) => x.rateItemId)).toEqual([added?.id]);
    // The load still names its original invoice; the new line names the supplemental one.
    const now = await getLoad(l.id);
    expect(now).toMatchObject({ status: "invoiced", invoice: { id: original.id } });
    expect((now.rateItems as Line[]).map((x) => x.billedOn?.invoiceId)).toEqual([original.id, supp.id]);
    const pdf = await send("GET", `/v1/invoices/${supp.id}/pdf`);
    expect(pdf.status).toBe(200);
    const listed = await ok(send("GET", `/v1/invoices?supplementsId=${original.id}`));
    expect((listed.items as Rec[]).map((i) => i.id)).toEqual([supp.id]);

    // A supplemental invoice is not supplemented itself.
    await refused(send("POST", "/v1/invoices", { supplementsId: supp.id }), 409, "invoice-supplemental");
    // The original is not voided under a live supplemental one.
    await refused(
      send("POST", `/v1/invoices/${original.id}/void`, { reason: "x" }),
      409,
      "invoice-has-supplementals",
    );
    // Voiding the supplemental one frees its line, which can then go.
    await ok(send("POST", `/v1/invoices/${supp.id}/void`, { reason: "Detention denied" }));
    expect((await lines(l.id))[1]?.billedOn).toBeNull();
    expect(await getLoad(l.id)).toMatchObject({ status: "invoiced", invoice: { id: original.id } });
    await ok(send("PATCH", `/v1/loads/${l.id}`, { rateItems: [{ id: billed.id }] }));
    // Then the original can be voided, and a void invoice is not supplemented.
    await ok(send("POST", `/v1/invoices/${original.id}/void`, { reason: "Rebill" }));
    await refused(send("POST", "/v1/invoices", { supplementsId: original.id }), 409, "invoice-void");
    await refused(
      send("POST", "/v1/invoices", { supplementsId: "0190a0a0-0000-7000-8000-000000000999" }),
      404,
      "not-found",
    );
  });

  it("numbers further supplements on and supplements a summary invoice across its loads", async () => {
    const c = await newCustomer();
    const a = await billable(c.id, 500);
    const b = await billable(c.id, 600);
    const sum = await ok(send("POST", "/v1/invoices", { loadIds: [a.id, b.id] }), 201);
    for (const [l, amount] of [
      [a, 40],
      [b, 60],
    ] as const) {
      const [first] = await lines(l.id);
      await ok(
        send("PATCH", `/v1/loads/${l.id}`, { rateItems: [{ id: first?.id }, { type: "lumper", amount }] }),
      );
    }
    const s1 = await ok(send("POST", "/v1/invoices", { supplementsId: sum.id }), 201);
    expect(s1).toMatchObject({ invoiceNumber: `${sum.invoiceNumber}-S1`, total: 100 });
    expect((s1.lines as Array<{ loadId: string }>).map((x) => x.loadId)).toEqual([a.id, b.id]);
    await ok(send("POST", `/v1/invoices/${s1.id}/void`, { reason: "Wrong amounts" }));
    const s2 = await ok(send("POST", "/v1/invoices", { supplementsId: sum.id }), 201);
    expect(s2).toMatchObject({ invoiceNumber: `${sum.invoiceNumber}-S2`, total: 100 });
  });

  it("bills a load cancelled as a TONU for its fee only, supplemental or not", async () => {
    const c = await newCustomer();
    const l = await billable(c.id, 1000);
    await ok(send("PUT", `/v1/loads/${l.id}/cancellation`, { reason: "tonu" }));
    await ok(send("PATCH", `/v1/loads/${l.id}`, { rateItems: [{ type: "tonu", amount: 250 }] }));
    const inv = await ok(send("POST", "/v1/invoices", { loadId: l.id }), 201);
    const [fee] = await lines(l.id);
    await ok(
      send("PATCH", `/v1/loads/${l.id}`, {
        rateItems: [{ id: fee?.id }, { type: "linehaul", amount: 1000 }],
      }),
    );
    await refused(send("POST", "/v1/invoices", { supplementsId: inv.id }), 409, "load-tonu-lines");
  });

  it("takes an unchanged list of lines without ids on an invoiced load", async () => {
    const c = await newCustomer();
    const l = await billable(c.id, 100);
    await ok(send("POST", "/v1/invoices", { loadId: l.id }), 201);
    await ok(
      send("PATCH", `/v1/loads/${l.id}`, {
        rateItems: [{ type: "other", description: "Guarantee", amount: 100 }],
      }),
    );
    await refused(
      send("PATCH", `/v1/loads/${l.id}`, {
        rateItems: [{ type: "other", description: "Guarantee", amount: 101 }],
      }),
      409,
      "load-invoiced",
    );
  });
});
