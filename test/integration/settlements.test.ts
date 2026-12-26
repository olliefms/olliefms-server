import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { job, principal } from "../../src/db/schema/index.js";
import { scanSettlements } from "../../src/settlements/scan.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Driver settlements (decisions ST5 to ST16): statements, adjustments,
// recurring deductions, escrow, the lock, and what a driver sees.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Line = { kind: string; amount: number | null; itemKey: string | null; [k: string]: unknown };

let t: TestApp;
let owner: H;
let billing: H;
let dispatcher: H;
let driverH: H;
let customerId: string;
let pickup: string;
let delivery: string;
let terminalId: string;
let n = 0;

const day = (offset: number) => {
  const d = new Date(Date.now() + offset * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(d);
};
// The first statement's period holds today; later ones follow it.
const period = (k: number) => ({ periodStart: day(-7 + 10 * k), periodEnd: day(2 + 10 * k) });

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "st-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "st-billing", password: PASSWORD, roles: ["billing"] });
  await createUser(t, { username: "st-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "st-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "st-owner")).headers;
  billing = (await accessTokenFor(t, "st-billing")).headers;
  dispatcher = (await accessTokenFor(t, "st-dispatcher")).headers;
  driverH = (await accessTokenFor(t, "st-driver")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Broker" }), 201)).id;
  const place = async (name: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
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
      send(owner, "POST", "/v1/terminals", {
        name: "Home",
        timezone: "America/Chicago",
        isDefault: true,
        payRates: {
          loadedRatePerMile: 0.5,
          deadheadRatePerMile: 0,
          extraStopFee: 0,
          detentionRatePerHour: 0,
          freeDwellMinutes: 120,
          lateGraceMinutes: 60,
        },
      }),
      201,
    )
  ).id;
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
  return r.status === 204 ? ({} as Rec) : ((await r.json()) as Rec);
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

const principalOf = async (username: string) =>
  (await t.db.select({ id: principal.id }).from(principal).where(eq(principal.username, username)))[0]?.id;

async function newDriver(extra: Record<string, unknown> = {}) {
  n += 1;
  return ok(send(owner, "POST", "/v1/drivers", { name: `Driver ${n}`, terminalId, ...extra }), 201);
}

// A completed trip of one load, `miles` loaded miles, for this driver.
async function completedTrip(driverId: string, miles: number) {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `ST-${n}` }), 201);
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: pickup, appointmentStart: "2026-12-04T15:00" },
        { type: "delivery", facilityId: delivery, appointmentStart: "2026-12-05T09:00" },
      ],
      rateItems: [{ type: "linehaul", amount: 2000 }],
    }),
    201,
  );
  let trip = await ok(
    send(owner, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId,
      loadedMiles: miles,
      deadheadMiles: 0,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  trip = await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
  for (const s of trip.stops as Rec[]) {
    const at = new Date().toISOString();
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, { actualArrival: at }));
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, { actualDeparture: at }));
  }
  return ok(send(owner, "PUT", `/v1/trips/${trip.id}/completion`));
}

const linesOf = (s: Rec, list = "lines") => s[list] as Line[];
const kinds = (s: Rec) => linesOf(s).map((l) => [l.kind, l.amount]);

describe("pay schedules (ST5)", () => {
  it("keeps a fleet default and a terminal's own", async () => {
    expect(await ok(send(owner, "GET", "/v1/settings/pay-schedule"))).toEqual({ paySchedule: null });
    // Clearing it is allowed, set or not.
    expect(await ok(send(owner, "PUT", "/v1/settings/pay-schedule", { paySchedule: null }))).toEqual({
      paySchedule: null,
    });
    await refused(
      send(owner, "PUT", "/v1/settings/pay-schedule", {
        paySchedule: { frequency: "weekly", payDayOffsetDays: 5 },
      }),
      400,
      "validation",
    );
    const set = await ok(
      send(billing, "PUT", "/v1/settings/pay-schedule", {
        paySchedule: { frequency: "weekly", anchor: "2026-12-06", payDayOffsetDays: 5 },
      }),
    );
    expect(set).toEqual({ paySchedule: { frequency: "weekly", anchor: "2026-12-06", payDayOffsetDays: 5 } });
    const terminal = await ok(
      send(owner, "PATCH", `/v1/terminals/${terminalId}`, {
        paySchedule: { frequency: "semimonthly", payDayOffsetDays: 3 },
      }),
    );
    expect(terminal.paySchedule).toEqual({ frequency: "semimonthly", anchor: null, payDayOffsetDays: 3 });
  });

  it("starts a draft for the latest semimonthly period that has ended", async () => {
    const d = await newDriver();
    const s = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id }), 201);
    expect(["01", "16"]).toContain(String(s.periodStart).slice(8));
    expect(s.status).toBe("draft");
    expect(s.number).toBeNull();
    await ok(send(billing, "DELETE", `/v1/settlements/${s.id}`), 204);
  });
});

describe("statements (ST6 to ST11)", () => {
  it("counts trips, adjustments and deductions, then locks them once approved", async () => {
    const d = await newDriver({ principalId: await principalOf("st-driver") });
    const trip = await completedTrip(d.id, 400);
    const bonus = await ok(
      send(billing, "POST", "/v1/pay-adjustments", {
        driverId: d.id,
        kind: "bonus",
        amount: 50,
        note: "Safety bonus",
      }),
      201,
    );
    await ok(
      send(billing, "POST", "/v1/pay-deductions", {
        driverId: d.id,
        kind: "insurance",
        amount: 30,
        startsOn: day(-30),
      }),
      201,
    );
    const draft = await ok(
      send(billing, "POST", "/v1/settlements", {
        driverId: d.id,
        ...period(0),
        internalNotes: "Check the fuel card",
        driverNotes: "Thanks for a good week",
      }),
      201,
    );
    expect(kinds(draft)).toEqual([
      ["trip_pay", 200],
      ["adjustment", 50],
      ["deduction", -30],
    ]);
    expect(draft).toMatchObject({ earnings: 250, deductions: 30, netPay: 220, carriedOut: 0 });

    // A driver never sees a draft.
    await refused(send(driverH, "GET", `/v1/settlements/${draft.id}`), 404, "not-found");
    expect((await ok(send(driverH, "GET", "/v1/settlements"))).items).toEqual([]);
    await refused(send(dispatcher, "GET", "/v1/settlements"), 403, "insufficient_scope");

    const approved = await ok(send(billing, "POST", `/v1/settlements/${draft.id}/approve`));
    expect(approved.status).toBe("approved");
    expect(approved.number).toMatch(/^ST-\d{4}-\d{4}$/);
    expect(linesOf(approved).every((l) => l.itemKey === null)).toBe(true);

    // Locked: the trip, the adjustment.
    await refused(send(owner, "DELETE", `/v1/trips/${trip.id}/completion`), 409, "settled");
    await refused(send(billing, "PATCH", `/v1/pay-adjustments/${bonus.id}`, { amount: 60 }), 409, "settled");
    const adj = await ok(send(billing, "GET", `/v1/pay-adjustments/${bonus.id}`));
    expect(adj.settledOn).toEqual({ id: draft.id, number: approved.number });

    // The driver sees it now, without the office's notes, and was told.
    const mine = await ok(send(driverH, "GET", `/v1/settlements/${draft.id}`));
    expect(mine).toMatchObject({ netPay: 220, driverNotes: "Thanks for a good week" });
    expect(mine).not.toHaveProperty("internalNotes");
    expect((await ok(send(driverH, "GET", "/v1/settlements"))).items).toHaveLength(1);
    const fanouts = await t.db.select().from(job).where(eq(job.kind, "notifications.fanout"));
    expect(
      fanouts.some((j) => {
        const p = j.payload as { type?: string; entity?: { id?: string } };
        return p.type === "settlement.approved" && p.entity?.id === draft.id;
      }),
    ).toBe(true);

    // Reopen, then approve again: same number. Paid: never changes.
    const reopened = await ok(send(billing, "POST", `/v1/settlements/${draft.id}/reopen`));
    expect(reopened).toMatchObject({ status: "draft", number: approved.number });
    await ok(send(owner, "DELETE", `/v1/trips/${trip.id}/completion`));
    await ok(send(owner, "PUT", `/v1/trips/${trip.id}/completion`));
    await ok(send(billing, "POST", `/v1/settlements/${draft.id}/approve`));
    const paid = await ok(
      send(billing, "POST", `/v1/settlements/${draft.id}/payment`, {
        paidOn: day(0),
        method: "ach",
        reference: "TRACE-1",
      }),
    );
    expect(paid).toMatchObject({ status: "paid", number: approved.number, payment: { method: "ach" } });
    await refused(send(billing, "POST", `/v1/settlements/${draft.id}/reopen`), 409, "settlement-state");

    // A correction goes on the next statement, naming the paid one.
    const fix = await ok(
      send(billing, "POST", "/v1/pay-adjustments", {
        driverId: d.id,
        kind: "other_earning",
        amount: 12.5,
        note: "Missed stop pay",
        correctsSettlementId: draft.id,
        occurredOn: period(1).periodStart,
      }),
      201,
    );
    expect(fix.correctsSettlementId).toBe(draft.id);
    await refused(
      send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(0) }),
      409,
      "settlement-period",
    );
    const next = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(1) }), 201);
    expect(kinds(next)).toEqual([
      ["adjustment", 12.5],
      ["deduction", -30],
    ]);
  });

  it("carries a shortfall forward and takes optional deductions only as far as pay goes", async () => {
    const d = await newDriver();
    await completedTrip(d.id, 100); // $50
    const escrow = await ok(
      send(billing, "POST", "/v1/escrow-accounts", {
        driverId: d.id,
        name: "Maintenance",
        targetAmount: 2500,
      }),
      201,
    );
    await ok(
      send(billing, "POST", "/v1/pay-deductions", {
        driverId: d.id,
        kind: "truck_lease",
        amount: 80,
        startsOn: day(-30),
        totalAmount: 1000,
      }),
      201,
    );
    await ok(
      send(billing, "POST", "/v1/pay-deductions", {
        driverId: d.id,
        kind: "escrow_deposit",
        amount: 100,
        startsOn: day(-30),
        escrowAccountId: escrow.id,
      }),
      201,
    );
    const s = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(0) }), 201);
    expect(s).toMatchObject({ earnings: 50, deductions: 80, netPay: 0, carriedOut: 30 });
    expect(linesOf(s, "skipped").map((l) => [l.kind, l.due])).toEqual([["deduction", 100]]);
    await ok(send(billing, "POST", `/v1/settlements/${s.id}/approve`));

    await completedTrip(d.id, 1000); // $500
    const next = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(1) }), 201);
    expect(kinds(next)).toEqual([
      ["trip_pay", 500],
      ["carried_balance", -30],
      ["deduction", -80],
      ["deduction", -100],
    ]);
    expect(next).toMatchObject({ netPay: 290 });
    await ok(send(billing, "POST", `/v1/settlements/${next.id}/approve`));
    const account = await ok(send(billing, "GET", `/v1/escrow-accounts/${escrow.id}`));
    expect(account.entries, JSON.stringify(account)).toHaveLength(1);
    expect(account.balance, JSON.stringify(account)).toBe(100);
    const lease = (await ok(send(billing, "GET", `/v1/drivers/${d.id}/pay-deductions`))).items as Rec[];
    expect(lease.find((x) => x.kind === "truck_lease")).toMatchObject({ taken: 160, remaining: 840 });
    // Still fed by the deposit deduction, and holding money.
    await refused(
      send(billing, "PATCH", `/v1/escrow-accounts/${escrow.id}`, { closedOn: day(0) }),
      409,
      "escrow-in-use",
    );
    const deposit = lease.find((x) => x.kind === "escrow_deposit") as Rec;
    await ok(send(billing, "PATCH", `/v1/pay-deductions/${deposit.id}`, { endsOn: day(-1) }));
    await refused(
      send(billing, "PATCH", `/v1/escrow-accounts/${escrow.id}`, { closedOn: day(0) }),
      409,
      "escrow-balance",
    );
  });

  it("holds an item over to the next statement", async () => {
    const d = await newDriver();
    await completedTrip(d.id, 200);
    let s = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(0) }), 201);
    const key = linesOf(s)[0]?.itemKey as string;
    s = await ok(send(billing, "POST", `/v1/settlements/${s.id}/holds`, { itemKey: key, held: true }));
    expect(linesOf(s)).toEqual([]);
    expect(linesOf(s, "held").map((l) => l.kind)).toEqual(["trip_pay"]);
    expect(s.earnings).toBe(0);
    s = await ok(send(billing, "POST", `/v1/settlements/${s.id}/holds`, { itemKey: key, held: false }));
    expect(s.earnings).toBe(100);
  });

  it("puts a hired driver's pay on the owner-operator's statement (ST7)", async () => {
    const boss = await newDriver({ classification: "owner_operator" });
    const hired = await newDriver({ settlesThroughDriverId: boss.id });
    expect(hired.settlesThroughDriverId).toBe(boss.id);
    await completedTrip(hired.id, 300);
    await refused(
      send(billing, "POST", "/v1/settlements", { driverId: hired.id, ...period(0) }),
      409,
      "settles-through",
    );
    const s = await ok(send(billing, "POST", "/v1/settlements", { driverId: boss.id, ...period(0) }), 201);
    expect(linesOf(s).map((l) => [l.kind, l.driverId, l.amount])).toEqual([["trip_pay", hired.id, 150]]);
    await refused(
      send(owner, "PATCH", `/v1/drivers/${hired.id}`, { settlesThroughDriverId: null }),
      409,
      "settlement-state",
    );
  });

  it("asks for the paper behind an owner-operator's chargeback", async () => {
    const d = await newDriver({ classification: "owner_operator" });
    const charge = { driverId: d.id, kind: "chargeback", amount: 75, note: "Cargo claim" };
    await refused(send(billing, "POST", "/v1/pay-adjustments", charge), 409, "documents-missing");
    const a = await ok(
      send(billing, "POST", "/v1/pay-adjustments", { ...charge, waiveDocuments: "Driver signed on paper" }),
      201,
    );
    expect(a.documentsWaived).toEqual({ reason: "Driver signed on paper" });
    const voided = await ok(send(billing, "POST", `/v1/pay-adjustments/${a.id}/void`, { reason: "Dropped" }));
    expect(voided.voided).toMatchObject({ reason: "Dropped" });
  });

  it("reimburses a driver's expense and locks it once settled", async () => {
    const d = await newDriver();
    const spent = await ok(
      send(owner, "POST", "/v1/expenses", {
        category: "parking",
        amount: 25,
        paidBy: "driver",
        chargeTo: "fleet",
        driverId: d.id,
        approve: { waiveDocuments: { reason: "Meter, no receipt" } },
      }),
      201,
    );
    const s = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(0) }), 201);
    expect(kinds(s)).toEqual([["reimbursement", 25]]);
    await ok(send(billing, "POST", `/v1/settlements/${s.id}/approve`));
    await refused(
      send(owner, "POST", `/v1/expenses/${spent.id}/void`, { reason: "Duplicate" }),
      409,
      "settled",
    );
    await refused(send(owner, "PATCH", `/v1/expenses/${spent.id}`, { amount: 30 }), 409, "settled");
    await ok(send(owner, "PATCH", `/v1/expenses/${spent.id}`, { notes: "Downtown lot" }));
    // Settled once only.
    const next = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(1) }), 201);
    expect(kinds(next)).toEqual([]);
  });

  it("does not resubmit a rejected expense an approved statement deducted", async () => {
    const d = await newDriver();
    const spent = await ok(
      send(owner, "POST", "/v1/expenses", {
        category: "supplies",
        amount: 40,
        paidBy: "company",
        chargeTo: "fleet",
        driverId: d.id,
      }),
      201,
    );
    await ok(
      send(owner, "POST", `/v1/expenses/${spent.id}/review`, {
        decision: "reject",
        note: "Personal",
        waiveDocuments: { reason: "Card record" },
      }),
    );
    const s = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(0) }), 201);
    expect(kinds(s)).toEqual([["expense_deduction", -40]]);
    await ok(send(billing, "POST", `/v1/settlements/${s.id}/approve`));
    await refused(send(owner, "POST", `/v1/expenses/${spent.id}/resubmit`), 409, "settled");
    await ok(send(billing, "POST", `/v1/settlements/${s.id}/reopen`));
    const back = await ok(send(owner, "POST", `/v1/expenses/${spent.id}/resubmit`));
    expect(back).toMatchObject({ status: "submitted", payEffect: null });
    expect(kinds(await ok(send(billing, "GET", `/v1/settlements/${s.id}`)))).toEqual([]);
  });

  it("pays escrow out by a withdrawal, never past the balance", async () => {
    const d = await newDriver({ classification: "lease_purchase" });
    const account = await ok(
      send(billing, "POST", "/v1/escrow-accounts", { driverId: d.id, name: "Escrow" }),
      201,
    );
    await ok(
      send(billing, "POST", `/v1/escrow-accounts/${account.id}/entries`, {
        kind: "opening",
        amount: 40,
        occurredOn: day(-20),
      }),
      201,
    );
    await ok(
      send(billing, "POST", "/v1/pay-adjustments", {
        driverId: d.id,
        kind: "escrow_withdrawal",
        amount: 60,
        note: "Return",
        escrowAccountId: account.id,
      }),
      201,
    );
    const s = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(0) }), 201);
    expect(kinds(s)).toEqual([["adjustment", 60]]);
    await refused(send(billing, "POST", `/v1/settlements/${s.id}/approve`), 409, "escrow-balance");
    await ok(
      send(billing, "POST", `/v1/escrow-accounts/${account.id}/entries`, {
        kind: "interest",
        amount: 20,
        occurredOn: day(-1),
      }),
      201,
    );
    await ok(send(billing, "POST", `/v1/settlements/${s.id}/approve`));
    const after = await ok(send(billing, "GET", `/v1/escrow-accounts/${account.id}`));
    expect(after.balance).toBe(0);
    await ok(send(billing, "PATCH", `/v1/escrow-accounts/${account.id}`, { closedOn: day(0) }));
  });
});

describe("settlement notices (ST13, ST14)", () => {
  it("raises pay due for a leased driver's unpaid statement, once", async () => {
    const d = await newDriver({ classification: "owner_operator" });
    await completedTrip(d.id, 100);
    const s = await ok(
      send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(0), payDate: day(1) }),
      201,
    );
    await ok(send(billing, "POST", `/v1/settlements/${s.id}/approve`));
    const raised = await scanSettlements(t.db, new Date(), 0);
    expect(raised).toBeGreaterThan(0);
    const keys = (await t.db.select().from(job).where(eq(job.kind, "notifications.fanout"))).map(
      (j) => j.payload as { type?: string; entity?: { id?: string } },
    );
    expect(keys.some((p) => p.type === "settlement.pay_due" && p.entity?.id === s.id)).toBe(true);
    // Once a day.
    expect(await scanSettlements(t.db, new Date(), 0)).toBe(0);
  });
});

describe("statement edge cases", () => {
  it("drafts every driver with pay due in one run", async () => {
    const yard = await ok(
      send(owner, "POST", "/v1/terminals", {
        name: "Run yard",
        timezone: "America/Chicago",
        payRates: {
          loadedRatePerMile: 0.5,
          deadheadRatePerMile: 0,
          extraStopFee: 0,
          detentionRatePerHour: 0,
          freeDwellMinutes: 120,
          lateGraceMinutes: 60,
        },
        paySchedule: { frequency: "weekly", anchor: "2026-12-06", payDayOffsetDays: 5 },
      }),
      201,
    );
    const a = await newDriver({ terminalId: yard.id });
    const b = await newDriver({ terminalId: yard.id });
    await newDriver({ terminalId: yard.id }); // nothing payable: no draft
    await completedTrip(a.id, 100);
    await completedTrip(b.id, 200);
    const run = await ok(
      send(billing, "POST", "/v1/settlements/run", { terminalId: yard.id, periodEnd: day(0) }),
    );
    const made = run.created as Rec[];
    expect(made.map((s) => [s.driverId, s.earnings]).sort()).toEqual(
      [
        [a.id, 50],
        [b.id, 100],
      ].sort(),
    );
    expect(run.skipped).toEqual([]);
  });

  it("keeps a draft's period after the last approved statement", async () => {
    const d = await newDriver();
    await completedTrip(d.id, 100);
    const first = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(0) }), 201);
    await ok(send(billing, "POST", `/v1/settlements/${first.id}/approve`));
    const next = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(1) }), 201);
    await refused(
      send(billing, "PATCH", `/v1/settlements/${next.id}`, { periodStart: day(-30), periodEnd: day(-20) }),
      409,
      "settlement-period",
    );
  });

  it("collects every balance carried out, a held one included", async () => {
    const d = await newDriver();
    const lease = { driverId: d.id, kind: "truck_lease", startsOn: day(-30) };
    await ok(send(billing, "POST", "/v1/pay-deductions", { ...lease, amount: 200, endsOn: day(2) }), 201);
    const a = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(0) }), 201);
    expect(a).toMatchObject({ carriedOut: 200 });
    await ok(send(billing, "POST", `/v1/settlements/${a.id}/approve`));
    await ok(
      send(billing, "POST", "/v1/pay-adjustments", {
        driverId: d.id,
        kind: "other_deduction",
        amount: 50,
        note: "Fuel advance",
        occurredOn: day(10),
      }),
      201,
    );
    let b = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(1) }), 201);
    b = await ok(
      send(billing, "POST", `/v1/settlements/${b.id}/holds`, { itemKey: `carried:${a.id}`, held: true }),
    );
    expect(b).toMatchObject({ carriedOut: 50 });
    await ok(send(billing, "POST", `/v1/settlements/${b.id}/approve`));
    const c = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(2) }), 201);
    expect(kinds(c)).toEqual([
      ["carried_balance", -200],
      ["carried_balance", -50],
    ]);
  });

  it("takes a hired driver's own carried balance on the owner-operator's statement", async () => {
    const boss = await newDriver({ classification: "owner_operator" });
    const hired = await newDriver();
    await ok(
      send(billing, "POST", "/v1/pay-adjustments", {
        driverId: hired.id,
        kind: "advance",
        amount: 300,
        note: "Cash advance",
      }),
      201,
    );
    const own = await ok(send(billing, "POST", "/v1/settlements", { driverId: hired.id, ...period(0) }), 201);
    expect(own).toMatchObject({ carriedOut: 300 });
    await ok(send(billing, "POST", `/v1/settlements/${own.id}/approve`));
    await ok(send(owner, "PATCH", `/v1/drivers/${hired.id}`, { settlesThroughDriverId: boss.id }));
    const s = await ok(send(billing, "POST", "/v1/settlements", { driverId: boss.id, ...period(1) }), 201);
    expect(linesOf(s).map((l) => [l.kind, l.driverId, l.amount])).toEqual([
      ["carried_balance", hired.id, -300],
    ]);
  });

  it("posts a deposit and a withdrawal on one statement as two entries", async () => {
    const d = await newDriver({ classification: "owner_operator" });
    await completedTrip(d.id, 1000); // $500
    const account = await ok(
      send(billing, "POST", "/v1/escrow-accounts", { driverId: d.id, name: "Escrow" }),
      201,
    );
    await ok(
      send(billing, "POST", `/v1/escrow-accounts/${account.id}/entries`, {
        kind: "opening",
        amount: 100,
        occurredOn: day(-20),
      }),
      201,
    );
    await ok(
      send(billing, "POST", "/v1/pay-deductions", {
        driverId: d.id,
        kind: "escrow_deposit",
        amount: 100,
        startsOn: day(-30),
        escrowAccountId: account.id,
      }),
      201,
    );
    await ok(
      send(billing, "POST", "/v1/pay-adjustments", {
        driverId: d.id,
        kind: "escrow_withdrawal",
        amount: 100,
        note: "Tire repair",
        escrowAccountId: account.id,
      }),
      201,
    );
    const s = await ok(send(billing, "POST", "/v1/settlements", { driverId: d.id, ...period(0) }), 201);
    await ok(send(billing, "POST", `/v1/settlements/${s.id}/approve`));
    const after = await ok(send(billing, "GET", `/v1/escrow-accounts/${account.id}`));
    expect((after.entries as Rec[]).map((e) => [e.kind, e.amount]).sort()).toEqual(
      [
        ["deposit", 100],
        ["opening", 100],
        ["withdrawal", -100],
      ].sort(),
    );
    expect(after.balance).toBe(100);
  });

  it("closes an escrow account only once nothing pays into it, then refuses moves", async () => {
    const d = await newDriver({ classification: "owner_operator" });
    const account = await ok(
      send(billing, "POST", "/v1/escrow-accounts", { driverId: d.id, name: "Escrow" }),
      201,
    );
    const deposit = await ok(
      send(billing, "POST", "/v1/pay-deductions", {
        driverId: d.id,
        kind: "escrow_deposit",
        amount: 100,
        startsOn: day(-30),
        escrowAccountId: account.id,
      }),
      201,
    );
    await refused(
      send(billing, "PATCH", `/v1/escrow-accounts/${account.id}`, { closedOn: day(0) }),
      409,
      "escrow-in-use",
    );
    await ok(send(billing, "PATCH", `/v1/pay-deductions/${deposit.id}`, { endsOn: day(-1) }));
    await ok(send(billing, "PATCH", `/v1/escrow-accounts/${account.id}`, { closedOn: day(0) }));
    await refused(
      send(billing, "POST", "/v1/pay-deductions", {
        driverId: d.id,
        kind: "escrow_deposit",
        amount: 100,
        startsOn: day(0),
        escrowAccountId: account.id,
      }),
      409,
      "escrow-closed",
    );
    await refused(
      send(billing, "POST", "/v1/pay-adjustments", {
        driverId: d.id,
        kind: "escrow_withdrawal",
        amount: 10,
        note: "Return",
        escrowAccountId: account.id,
      }),
      409,
      "escrow-closed",
    );
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/settlements");
  await expectPages(t.app, owner, "/v1/pay-adjustments");
  await expectPages(t.app, owner, "/v1/pay-adjustments?open=true", 0);
});
