import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import {
  bonusAward,
  invoice,
  invoiceDelivery,
  principal,
  trailer,
  trip as tripTable,
} from "../../src/db/schema/index.js";
import type { Role } from "../../src/idp/roles.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// What waits for the office beside the trucks: each kind appears when its cause
// does, goes when it is dealt with, and reaches only those who could.

const PASSWORD = "correct horse battery";
const HOUR = 3_600_000;
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Item = {
  key: string;
  kind: string;
  section: string;
  urgency: string;
  subject: { type: string; id: string; label: string };
  related: Array<{ type: string; id: string; label: string }>;
  facts: Record<string, unknown>;
  operations: string[];
};

let t: TestApp;
const as: Record<"owner" | "dispatcher" | "billing" | "safety" | "driver", H> = {} as never;
let driverId: string;
let place: string;
let n = 0;

function send(h: H, method: string, path: string, body?: unknown) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function ok<T = Rec>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (r.status === 204 ? {} : await r.json()) as T;
}
const ahead = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const day = (days: number) => ahead(days * 24).slice(0, 10);
const listed = async (h: H, kind: string) =>
  (await ok<{ items: Item[] }>(send(h, "GET", `/v1/attention?limit=100&kind=${kind}`))).items;
const of = async (h: H, kind: string, id: string) =>
  (await listed(h, kind)).filter((i) => i.subject.id === id || i.related.some((r) => r.id === id));
const newDriver = () => ok(send(as.owner, "POST", "/v1/drivers", { name: `Office ${++n}` }), 201);
const newCustomer = (extra: Record<string, unknown> = {}) =>
  ok(send(as.owner, "POST", "/v1/customers", { name: `Customer ${++n}`, ...extra }), 201);

beforeAll(async () => {
  t = await testApp();
  for (const who of ["owner", "dispatcher", "billing", "safety", "driver"] as const) {
    await createUser(t, { username: `ao-${who}`, password: PASSWORD, roles: [who as Role] });
    as[who] = (await accessTokenFor(t, `ao-${who}`)).headers;
  }
  await ok(send(as.owner, "POST", "/v1/terminals", { name: "Home", timezone: "UTC", isDefault: true }), 201);
  place = (
    await ok(
      send(as.owner, "POST", "/v1/facilities", {
        name: "Dock",
        address: { line1: "1 Main St", city: "Dallas", state: "TX" },
        timezone: "America/Chicago",
        lat: 32.78,
        lng: -96.8,
      }),
      201,
    )
  ).id;
  const [p] = await t.db.select().from(principal).where(eq(principal.username, "ao-driver"));
  driverId = (await ok(send(as.owner, "POST", "/v1/drivers", { name: "Dee", principalId: p?.id }), 201)).id;
  as.driver = (await accessTokenFor(t, "ao-driver")).headers;
});
afterAll(async () => {
  await t?.stop();
});

describe("trips to dispatch soon", () => {
  const assigned = async (starts: number, driver?: string, before: unknown[] = []) => {
    const truck = await ok(send(as.owner, "POST", "/v1/trucks", { unitNumber: `AO-${++n}` }), 201);
    const customer = await newCustomer();
    const load = await ok(
      send(as.owner, "POST", "/v1/loads", {
        customerId: customer.id,
        stops: [
          { type: "pickup", facilityId: place, appointmentStart: ahead(starts) },
          { type: "delivery", facilityId: place, appointmentStart: ahead(starts + 40) },
        ],
        rateItems: [{ type: "linehaul", amount: 1000 }],
      }),
      201,
    );
    return ok(
      send(as.dispatcher, "POST", "/v1/trips", {
        truckId: truck.id,
        driverId: driver ?? (await newDriver()).id,
        loadedMiles: 400,
        stops: [...before, ...(load.stops as Rec[]).map((s) => ({ loadStopId: s.id }))],
      }),
      201,
    );
  };

  it("lists one with truck and driver four hours ahead, until it is dispatched", async () => {
    const later = await assigned(6);
    expect(await of(as.dispatcher, "trip_dispatch_due", later.id)).toEqual([]);
    const soon = await assigned(3);
    expect(await of(as.dispatcher, "trip_dispatch_due", soon.id)).toMatchObject([
      { section: "trips", urgency: "now", operations: ["trips.dispatch", "trips.update"] },
    ]);
    await ok(send(as.dispatcher, "PUT", `/v1/trips/${soon.id}/dispatch`));
    expect(await of(as.dispatcher, "trip_dispatch_due", soon.id)).toEqual([]);
  });

  it("goes by the first stop with a time, for a trip that starts from a yard", async () => {
    const trip = await assigned(2, undefined, [{ kind: "terminal", facilityId: place }]);
    expect(await of(as.dispatcher, "trip_dispatch_due", trip.id)).toMatchObject([
      { facts: { stopId: (trip.stops as Rec[])[1]?.id } },
    ]);
  });

  it("says nothing of a trip already listed for something else, or whose driver is out", async () => {
    const late = await assigned(-3);
    const about = (await ok<{ items: Item[] }>(send(as.dispatcher, "GET", "/v1/attention?limit=100"))).items;
    const kinds = about.filter((i) => i.subject.id === late.id).map((i) => i.kind);
    expect(kinds.length).toBeGreaterThan(0);
    expect(kinds).not.toContain("trip_dispatch_due");
    const who = await newDriver();
    const out = await assigned(1, who.id);
    await ok(send(as.dispatcher, "PUT", `/v1/trips/${out.id}/dispatch`));
    const next = await assigned(3, who.id);
    expect(await of(as.dispatcher, "trip_dispatch_due", next.id)).toEqual([]);
  });
});

describe("invoices never sent", () => {
  const invoiced = async (extra: Record<string, unknown> = {}) => {
    const customer = await newCustomer(extra);
    const load = await ok(
      send(as.owner, "POST", "/v1/loads", {
        customerId: customer.id,
        kind: "administrative",
        rateItems: [{ type: "other", description: "Work", amount: 400 }],
      }),
      201,
    );
    return ok(send(as.owner, "POST", "/v1/invoices", { loadId: load.id }), 201);
  };

  it("lists one until it is sent, and again when the email fails", async () => {
    const inv = await invoiced();
    expect(await of(as.billing, "invoice_unsent", inv.id)).toMatchObject([
      { section: "billing", urgency: "today", facts: { balance: 400 }, operations: ["invoices.send"] },
    ]);
    expect(await listed(as.safety, "invoice_unsent")).toEqual([]);
    const noRates = await accessTokenFor(t, "ao-owner", [SCOPE.loadsRead, SCOPE.loadsInvoice]);
    const [plain] = await of(noRates.headers, "invoice_unsent", inv.id);
    expect(plain?.operations).toEqual(["invoices.send"]);
    expect(plain?.facts).not.toHaveProperty("balance");
    expect(plain?.facts).not.toHaveProperty("amount");
    await ok(send(as.billing, "POST", `/v1/invoices/${inv.id}/send`, { method: "portal" }), 201);
    expect(await of(as.billing, "invoice_unsent", inv.id)).toEqual([]);
    const set = (status: "failed" | "queued") =>
      t.db.update(invoiceDelivery).set({ status }).where(eq(invoiceDelivery.invoiceId, inv.id));
    await set("queued");
    expect(await of(as.billing, "invoice_unsent", inv.id)).toEqual([]);
    await set("failed");
    expect(await of(as.billing, "invoice_unsent", inv.id)).toHaveLength(1);
  });

  it("leaves out a customer who is sent none, and one paid, past due or void", async () => {
    const none = await invoiced({ invoiceDelivery: { method: "none" } });
    expect(await of(as.billing, "invoice_unsent", none.id)).toEqual([]);
    const paid = await invoiced();
    await ok(send(as.billing, "PUT", `/v1/invoices/${paid.id}/payment`, { paidOn: day(0) }));
    expect(await of(as.billing, "invoice_unsent", paid.id)).toEqual([]);
    const old = await invoiced();
    await t.db
      .update(invoice)
      .set({ invoicedOn: day(-60), dueOn: day(-30) })
      .where(eq(invoice.id, old.id));
    expect(await of(as.billing, "invoice_unsent", old.id)).toEqual([]);
    expect(await of(as.billing, "invoice_overdue", old.id)).toHaveLength(1);
  });
});

describe("driver pay", () => {
  it("lists a draft to approve, then the statement on its pay date, until it is paid", async () => {
    const d = await newDriver();
    await ok(
      send(as.billing, "POST", "/v1/pay-adjustments", {
        driverId: d.id,
        kind: "bonus",
        amount: 50,
        note: "Thanks",
        occurredOn: day(-4),
      }),
      201,
    );
    const make = (payDate: string) =>
      ok(
        send(as.billing, "POST", "/v1/settlements", {
          driverId: d.id,
          periodStart: day(-8),
          periodEnd: day(-2),
          payDate,
        }),
        201,
      );
    const s = await make(day(3));
    const [draft] = await of(as.billing, "settlement_to_approve", s.id);
    expect(draft).toMatchObject({
      section: "driver_pay",
      urgency: "soon",
      related: [{ type: "driver", id: d.id }],
      facts: { periodStart: day(-8), periodEnd: day(-2), dueOn: day(3), daysLeft: 3 },
      operations: ["settlements.approve"],
    });
    expect(draft?.facts).not.toHaveProperty("cost");
    for (const h of [as.dispatcher, as.driver]) expect(await listed(h, "settlement_to_approve")).toEqual([]);
    await ok(send(as.billing, "POST", `/v1/settlements/${s.id}/approve`));
    expect(await of(as.billing, "settlement_to_approve", s.id)).toEqual([]);
    // Its day has not come.
    expect(await of(as.billing, "settlement_to_pay", s.id)).toEqual([]);
    await ok(send(as.billing, "POST", `/v1/settlements/${s.id}/reopen`));
    await ok(send(as.billing, "PATCH", `/v1/settlements/${s.id}`, { payDate: day(0) }));
    await ok(send(as.billing, "POST", `/v1/settlements/${s.id}/approve`));
    expect(await of(as.billing, "settlement_to_pay", s.id)).toMatchObject([
      { urgency: "today", facts: { cost: 50 }, operations: ["settlements.pay"] },
    ]);
    await ok(
      send(as.billing, "POST", `/v1/settlements/${s.id}/payment`, { paidOn: day(0), method: "check" }),
    );
    expect(await of(as.billing, "settlement_to_pay", s.id)).toEqual([]);
  });

  it("lists every bonus the review asks about, until it is decided", async () => {
    expect(await listed(as.owner, "bonus_to_review")).toEqual([]);
    const d = await ok(
      send(as.owner, "POST", "/v1/drivers", { name: `Office ${++n}`, hiredOn: "2020-05-05" }),
      201,
    );
    // A trip last month, since nobody without one is owed a bonus.
    const truck = await ok(send(as.owner, "POST", "/v1/trucks", { unitNumber: `AO-${++n}` }), 201);
    const trip = await ok(
      send(as.owner, "POST", "/v1/trips", {
        driverId: d.id,
        truckId: truck.id,
        loadedMiles: 400,
        deadheadMiles: 0,
        stops: [{ kind: "terminal", facilityId: place }],
      }),
      201,
    );
    await ok(send(as.owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
    const last = new Date();
    last.setUTCDate(0);
    last.setUTCHours(12);
    await ok(
      send(as.owner, "PATCH", `/v1/trips/${trip.id}/stops/${(trip.stops as Rec[])[0]?.id}`, {
        actualArrival: ahead(-1),
        actualDeparture: ahead(-0.5),
      }),
    );
    await ok(send(as.owner, "PUT", `/v1/trips/${trip.id}/completion`));
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: last, startedAt: last, deliveredAt: last, completedAt: last })
      .where(eq(tripTable.id, trip.id));
    const start = new Date();
    start.setUTCDate(1);
    start.setUTCMonth(start.getUTCMonth() - 2);
    const program = await ok(
      send(as.owner, "POST", "/v1/bonus-programs", {
        name: "Clean record",
        category: "safety",
        period: "month",
        startsOn: start.toISOString().slice(0, 10),
        rules: {
          who: { driverIds: [d.id] },
          base: { basis: "amount", rate: 100 },
        },
      }),
      201,
    );
    type Review = { items: Array<{ driverId: string; key: string; from: string }> };
    const review = async () => (await ok<Review>(send(as.owner, "GET", "/v1/bonus-awards/review"))).items;
    const asked = await review();
    expect(asked.length).toBeGreaterThan(0);
    const items = await listed(as.owner, "bonus_to_review");
    expect(items.map((i) => `${i.related[0]?.id} ${i.facts.periodStart}`).sort()).toEqual(
      asked.map((r) => `${r.driverId} ${r.from}`).sort(),
    );
    expect(items[0]).toMatchObject({
      section: "driver_pay",
      subject: { type: "bonus_program", id: program.id, label: "Clean record" },
      operations: ["bonusAwards.decide"],
    });
    expect(await listed(as.dispatcher, "bonus_to_review")).toEqual([]);
    // The answer kept is let go once one is decided, not after its ten minutes.
    const mine = asked.find((r) => r.driverId === d.id);
    await ok(
      send(as.owner, "POST", "/v1/bonus-awards", {
        decision: "approved",
        items: [{ programId: program.id, driverId: d.id, key: mine?.key, seen: 100 }],
      }),
    );
    expect((await listed(as.owner, "bonus_to_review")).length).toBe(asked.length - 1);
    // Something changed since: kept as it was, it is dealt with at once.
    const awards = await t.db
      .update(bonusAward)
      .set({ computed: "90.00" })
      .where(eq(bonusAward.driverId, d.id))
      .returning({ id: bonusAward.id });
    expect(await of(as.owner, "bonus_to_review", d.id)).toMatchObject([
      {
        facts: { review: "changed", awardId: awards[0]?.id },
        operations: ["bonusAwards.keep", "bonusAwards.undo"],
      },
    ]);
    await ok(send(as.owner, "POST", `/v1/bonus-awards/${awards[0]?.id}/keep`, { seen: 100 }));
    expect(await of(as.owner, "bonus_to_review", d.id)).toEqual([]);
  });
});

describe("the books", () => {
  it("lists a bill a week ahead until it is paid, and an account's lines as one", async () => {
    const A = "/v1/accounting";
    await ok(send(as.owner, "POST", `${A}/books`, { startsOn: `${day(-40).slice(0, 8)}01` }), 201);
    const chart = await ok<{ items: Array<{ id: string; number: string; name: string }> }>(
      send(as.owner, "GET", `${A}/accounts`),
    );
    const shop = chart.items.find((a) => a.number === "5200");
    const cash = chart.items.find((a) => a.number === "1000");
    const vendor = await ok(
      send(as.owner, "POST", `${A}/vendors`, { name: "Joe's Shop", defaultAccountId: shop?.id }),
      201,
    );
    const bill = (dueOn: string) =>
      ok(
        send(as.owner, "POST", `${A}/bills`, {
          vendorId: vendor.id,
          billNumber: `J-${++n}`,
          billedOn: day(-20),
          dueOn,
          lines: [{ amount: 100 }],
        }),
        201,
      );
    const far = await bill(day(20));
    const voided = await bill(day(-3));
    await ok(send(as.owner, "POST", `${A}/bills/${voided.id}/void`, { reason: "Entered twice" }));
    expect(await of(as.owner, "bill_due", voided.id)).toEqual([]);
    const next = await bill(day(5));
    const late = await bill(day(-2));
    expect(await of(as.owner, "bill_due", far.id)).toEqual([]);
    expect(await of(as.owner, "bill_due", next.id)).toMatchObject([
      { urgency: "soon", facts: { daysLeft: 5 } },
    ]);
    expect(await of(as.owner, "bill_due", late.id)).toMatchObject([
      {
        section: "accounting",
        urgency: "now",
        subject: { type: "bill", label: late.billNumber },
        facts: { vendor: "Joe's Shop", daysLeft: -2, cost: 100 },
        operations: ["accounting.createBillPayment"],
      },
    ]);
    expect(await listed(as.dispatcher, "bill_due")).toEqual([]);

    const pay = (amount: number) =>
      ok(
        send(as.owner, "POST", `${A}/bill-payments`, {
          vendorId: vendor.id,
          paidOn: day(0),
          method: "check",
          applications: [{ billId: late.id, amount }],
        }),
        201,
      );
    await pay(40);
    expect(await of(as.owner, "bill_due", late.id)).toMatchObject([{ facts: { cost: 60 } }]);
    await pay(60);
    expect(await of(as.owner, "bill_due", late.id)).toEqual([]);

    const bank = await ok(
      send(as.owner, "POST", `${A}/bank-accounts`, { accountId: cash?.id, kind: "bank" }),
      201,
    );
    expect(await listed(as.owner, "bank_lines_to_match")).toEqual([]);
    const csv = `Date,Description,Amount\n${day(-3)},TOLL,-8.00\n${day(-2)},FUEL,-90.00\n`;
    await ok(send(as.owner, "POST", `${A}/bank-accounts/${bank.id}/imports`, { csv, name: "s.csv" }), 201);
    expect(await listed(as.owner, "bank_lines_to_match")).toMatchObject([
      {
        section: "accounting",
        subject: { type: "bank_account", id: bank.id, label: cash?.name },
        facts: { lines: 2 },
        operations: ["accounting.matchBankLines"],
      },
    ]);
    // As many as the account's own page lists as open.
    const open = async () =>
      (await ok<{ items: Rec[] }>(send(as.owner, "GET", `${A}/bank-accounts/${bank.id}/lines?status=open`)))
        .items;
    await ok(
      send(as.owner, "PATCH", `${A}/bank-lines/${(await open())[0]?.id}`, { ignoreReason: "Not ours" }),
    );
    expect(await open()).toHaveLength(1);
    expect(await listed(as.owner, "bank_lines_to_match")).toMatchObject([{ facts: { lines: 1 } }]);
  });
});

describe("what drivers entered", () => {
  it("lists a trailer a driver added until the office has checked it", async () => {
    const made = await ok(
      send(as.owner, "POST", "/v1/trailers", { unitNumber: `TR-${++n}`, type: "dry_van" }),
      201,
    );
    expect(await of(as.owner, "trailer_to_check", made.id)).toEqual([]);
    await t.db.update(trailer).set({ needsReview: true }).where(eq(trailer.id, made.id));
    expect(await of(as.owner, "trailer_to_check", made.id)).toMatchObject([
      { section: "equipment", urgency: "soon", operations: ["trailers.update"] },
    ]);
    expect(await listed(as.driver, "trailer_to_check")).toEqual([]);
    await ok(send(as.owner, "PATCH", `/v1/trailers/${made.id}`, { needsReview: false }));
    expect(await of(as.owner, "trailer_to_check", made.id)).toEqual([]);
  });

  it("lists a stop tip that waits for the office", async () => {
    const truck = await ok(send(as.owner, "POST", "/v1/trucks", { unitNumber: `AO-${++n}` }), 201);
    const trip = await ok(
      send(as.owner, "POST", "/v1/trips", {
        driverId,
        truckId: truck.id,
        stops: [{ kind: "terminal", facilityId: place }],
      }),
      201,
    );
    await ok(send(as.owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
    const at = `/v1/trips/${trip.id}/stops/${(trip.stops as Rec[])[0]?.id}/tips`;
    const tip = await ok(send(as.driver, "POST", at, { topic: "hazard", text: "Low wires." }), 201);
    const waits = (await ok<{ items: Rec[] }>(send(as.owner, "GET", "/v1/facility-tips?needsReview=true")))
      .items;
    expect(waits.map((w) => w.id)).toEqual([tip.id]);
    expect(await listed(as.owner, "tip_to_review")).toMatchObject([
      {
        section: "facilities",
        subject: { type: "facility_tip", id: tip.id, label: "Dock" },
        facts: { topic: "hazard" },
        operations: ["facilityTips.update"],
      },
    ]);
    expect(await listed(as.driver, "tip_to_review")).toEqual([]);
    await ok(send(as.owner, "PATCH", `/v1/facility-tips/${tip.id}`, { checked: true }));
    expect(await listed(as.owner, "tip_to_review")).toEqual([]);
  });
});
