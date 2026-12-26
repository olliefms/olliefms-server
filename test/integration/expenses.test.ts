import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { events, job, principal } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Expenses (decisions E1-E13): drivers record their own, the office reviews,
// receipts are R24 documents, and what an expense does to pay is derived.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const PDF = new TextEncoder().encode("%PDF-1.7\n%receipt\n");

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let storeDir: string;
let owner: H;
let dispatcher: H;
let billing: H;
let driverUser: H;
let otherDriverUser: H;
let ownerNoPay: H;
let dan: Rec;
let olga: Rec; // an owner-operator
let customerId: string;
let pickup: string;
let delivery: string;
let ownerPrincipal: string;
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
  return r.status === 204 ? ({} as Rec) : ((await r.json()) as Rec);
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

function upload(h: H, metadata: unknown) {
  const form = new FormData();
  form.set("metadata", JSON.stringify(metadata));
  form.append("page", new Blob([PDF as Uint8Array<ArrayBuffer>]), "receipt.pdf");
  return t.app.request("/v1/documents", { method: "POST", headers: h, body: form });
}

const principalOf = async (username: string) => {
  const [row] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, username));
  return row?.id as string;
};

// A dispatched trip for a driver, seated in a fresh truck.
async function dispatchedTrip(driverId: string) {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `EXP-${n}` }), 201);
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driverId] }));
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: pickup, appointmentStart: "2026-12-01T08:00" },
        { type: "delivery", facilityId: delivery, appointmentStart: "2026-12-02T09:00" },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
  const trip = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
  return { trip, load, truck };
}

let dansTrip: Awaited<ReturnType<typeof dispatchedTrip>> | undefined;
const danTrip = async () => {
  dansTrip ??= await dispatchedTrip(dan.id);
  return dansTrip;
};

const submit = (h: H, body: Record<string, unknown>) =>
  send(h, "POST", "/v1/expenses", { category: "fuel", amount: 412.37, paidBy: "company", ...body });

const review = (h: H, id: string, body: Record<string, unknown>) =>
  send(h, "POST", `/v1/expenses/${id}/review`, body);

beforeAll(async () => {
  storeDir = await mkdtemp(join(tmpdir(), "olliefms-expenses-"));
  t = await testApp({ DOCUMENT_STORE_PATH: storeDir });
  await createUser(t, { username: "exp-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "exp-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "exp-billing", password: PASSWORD, roles: ["billing"] });
  await createUser(t, { username: "exp-driver", password: PASSWORD, roles: ["driver"] });
  await createUser(t, { username: "exp-olga", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "exp-owner")).headers;
  ownerNoPay = (
    await accessTokenFor(t, "exp-owner", [SCOPE.expensesRead, SCOPE.expensesWrite, SCOPE.expensesReview])
  ).headers;
  dispatcher = (await accessTokenFor(t, "exp-dispatcher")).headers;
  billing = (await accessTokenFor(t, "exp-billing")).headers;
  ownerPrincipal = await principalOf("exp-owner");
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Expense Shipper" }), 201)).id;
  const place = async (name: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "Memphis", state: "TN" },
          lat: 35.1,
          lng: -90,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  pickup = await place("Expense pickup");
  delivery = await place("Expense delivery");
  dan = await ok(
    send(owner, "POST", "/v1/drivers", { name: "Dan Expense", principalId: await principalOf("exp-driver") }),
    201,
  );
  olga = await ok(
    send(owner, "POST", "/v1/drivers", {
      name: "Olga Owner-Op",
      principalId: await principalOf("exp-olga"),
      classification: "owner_operator",
    }),
    201,
  );
  driverUser = (await accessTokenFor(t, "exp-driver")).headers;
  otherDriverUser = (await accessTokenFor(t, "exp-olga")).headers;
});
afterAll(async () => {
  await t?.stop();
  if (storeDir) await rm(storeDir, { recursive: true, force: true });
});

describe("recording", () => {
  it("makes a driver's expense their own, on the trip and truck they are on now", async () => {
    const { trip, truck } = await danTrip();
    const e = await ok(
      submit(driverUser, { vendor: "Pilot #412", fuelType: "diesel", quantity: 101.5, unit: "gal" }),
      201,
    );
    expect(e).toMatchObject({
      status: "submitted",
      disposition: null,
      driverId: dan.id,
      tripId: trip.id,
      truckId: truck.id,
      chargeTo: "fleet",
      billable: false,
      amount: 412.37,
      quantity: 101.5,
      unit: "gal",
      payEffect: null,
      source: "manual",
    });
    const [created] = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, e.id), eq(events.type, "expense.created")));
    expect(created?.payload).toMatchObject({ category: "fuel", driverId: dan.id, tripId: trip.id });
  });

  it("charges an owner-operator's costs to them, except lumpers and scales", async () => {
    const fuel = await ok(submit(otherDriverUser, { incurredOn: "2026-11-30" }), 201);
    expect(fuel).toMatchObject({ driverId: olga.id, chargeTo: "driver", tripId: null });
    const lumper = await ok(
      submit(otherDriverUser, { category: "lumper", paidBy: "driver", amount: 150 }),
      201,
    );
    expect(lumper.chargeTo).toBe("fleet");
    const office = await ok(submit(owner, { driverId: olga.id, chargeTo: "fleet" }), 201);
    expect(office.chargeTo).toBe("fleet");
  });

  it("keeps a driver to their own fields, trips and equipment", async () => {
    await refused(submit(driverUser, { chargeTo: "driver" }), 403, "insufficient_scope");
    await refused(submit(driverUser, { driverId: olga.id }), 403, "insufficient_scope");
    await refused(submit(driverUser, { billable: true }), 403, "insufficient_scope");
    const olgas = await dispatchedTrip(olga.id);
    await refused(submit(driverUser, { tripId: olgas.trip.id }), 422, "link-unavailable");
    await refused(submit(driverUser, { truckId: olgas.truck.id }), 422, "link-unavailable");
    await refused(
      submit(owner, { truckId: "019b0000-0000-7000-8000-000000000000" }),
      422,
      "link-unavailable",
    );
  });

  it("judges the truck and trailer kept when a driver moves the day", async () => {
    const { truck } = await danTrip();
    const e = await ok(submit(driverUser, { truckId: truck.id }), 201);
    const patch = (h: H, body: unknown) => send(h, "PATCH", `/v1/expenses/${e.id}`, body);
    const day = "2026-01-05";
    await refused(patch(driverUser, { incurredOn: day }), 422, "link-unavailable");
    await refused(patch(driverUser, { incurredOn: day, truckId: truck.id }), 422, "link-unavailable");
    await refused(patch(driverUser, { incurredOn: day, notes: "Typo" }), 422, "link-unavailable");
    expect((await ok(send(owner, "GET", `/v1/expenses/${e.id}`))).incurredOn).toBe(e.incurredOn);
    // Without the truck it may move, and the truck can't come back on that day.
    await ok(patch(driverUser, { incurredOn: day, truckId: null }));
    await refused(patch(driverUser, { truckId: truck.id }), 422, "link-unavailable");
    // The office names any truck on any day.
    await ok(patch(owner, { truckId: truck.id }));
    // What the driver did not move is not judged again.
    await ok(patch(driverUser, { notes: "Receipt attached" }));
  });

  it("refuses fuel detail on other categories, future dates and bad amounts", async () => {
    await refused(submit(owner, { category: "parking", fuelType: "diesel" }), 400, "validation");
    await refused(submit(owner, { quantity: 50 }), 400, "validation");
    await refused(submit(owner, { incurredOn: "2099-01-01" }), 400, "validation");
    await refused(submit(owner, { amount: 0 }), 400, "validation");
    await refused(submit(owner, { amount: 1.234 }), 400, "validation");
  });
});

describe("review", () => {
  it("needs a receipt (or a waiver) when the review changes the driver's pay", async () => {
    const e = await ok(submit(driverUser, { category: "parking", amount: 25, paidBy: "driver" }), 201);
    await refused(review(owner, e.id, { decision: "approve" }), 409, "documents-missing");
    const receipt = await ok(
      upload(driverUser, { type: "parking_receipt", links: [{ kind: "expense", id: e.id }] }),
      201,
    );
    // The driver reads the receipt behind their own expense.
    await ok(send(driverUser, "GET", `/v1/documents/${receipt.id}`));
    await refused(send(otherDriverUser, "GET", `/v1/documents/${receipt.id}`), 404, "not-found");
    const approved = await ok(review(owner, e.id, { decision: "approve" }));
    expect(approved).toMatchObject({
      status: "approved",
      disposition: "approved",
      approvedAmount: 25,
      documentIds: [receipt.id],
      payEffect: { kind: "reimburse", amount: 25 },
    });
    // The driver sees their own pay effect; a reader without pay:read does not.
    expect((await ok(send(driverUser, "GET", `/v1/expenses/${e.id}`))).payEffect).toEqual({
      kind: "reimburse",
      amount: 25,
    });
    expect("payEffect" in (await ok(send(dispatcher, "GET", `/v1/expenses/${e.id}`)))).toBe(false);
    expect("payEffect" in (await ok(send(ownerNoPay, "GET", `/v1/expenses/${e.id}`)))).toBe(false);
    // Reviewed by someone else: the submitter is notified.
    const fanouts = await t.db.select().from(job).where(eq(job.kind, "notifications.fanout"));
    expect(
      fanouts.some(
        (j) =>
          (j.payload as { type?: string; entity?: { id?: string } }).type === "expense.reviewed" &&
          (j.payload as { entity: { id: string } }).entity.id === e.id,
      ),
    ).toBe(true);
  });

  it("records a waiver and approves part with a note", async () => {
    const e = await ok(submit(driverUser, { category: "repair", amount: 300, paidBy: "driver" }), 201);
    await refused(
      review(owner, e.id, {
        decision: "approve",
        approvedAmount: 200,
        waiveDocuments: { reason: "Shop emailed it" },
      }),
      400,
      "validation",
    );
    await refused(review(owner, e.id, { decision: "approve", approvedAmount: 301 }), 400, "validation");
    const partial = await ok(
      review(owner, e.id, {
        decision: "approve",
        approvedAmount: 200,
        note: "Wiper blades are on the driver",
        waiveDocuments: { reason: "Shop emailed it" },
      }),
    );
    expect(partial).toMatchObject({
      disposition: "partial",
      approvedAmount: 200,
      documentsWaived: { reason: "Shop emailed it" },
      payEffect: { kind: "reimburse", amount: 200 },
      review: { note: "Wiper blades are on the driver" },
    });
  });

  it("deducts company-paid costs a driver carries, and the denied part of the fleet's", async () => {
    const olgaFuel = await ok(submit(otherDriverUser, { amount: 500, incurredOn: "2026-11-29" }), 201);
    const charged = await ok(
      review(owner, olgaFuel.id, { decision: "approve", waiveDocuments: { reason: "Card statement" } }),
    );
    expect(charged.payEffect).toEqual({ kind: "deduct", amount: 500 });
    const fleetFuel = await ok(submit(driverUser, { amount: 80 }), 201);
    const rejected = await ok(
      review(owner, fleetFuel.id, {
        decision: "reject",
        note: "Personal vehicle",
        waiveDocuments: { reason: "Card statement" },
      }),
    );
    expect(rejected).toMatchObject({
      status: "rejected",
      disposition: "rejected",
      payEffect: { kind: "deduct", amount: 80 },
    });
    // A company-paid fleet cost approved in full changes nothing, so needs no receipt.
    const plain = await ok(submit(driverUser, { amount: 90 }), 201);
    expect((await ok(review(owner, plain.id, { decision: "approve" }))).payEffect).toBeNull();
  });

  it("needs a note to reject, and a rejected expense goes back to submitted when edited", async () => {
    const e = await ok(submit(driverUser, { category: "supplies", amount: 40 }), 201);
    await refused(review(owner, e.id, { decision: "reject" }), 400, "validation");
    await ok(
      review(owner, e.id, { decision: "reject", note: "Wrong amount", waiveDocuments: { reason: "x" } }),
    );
    const fixed = await ok(send(driverUser, "PATCH", `/v1/expenses/${e.id}`, { amount: 14 }));
    expect(fixed).toMatchObject({ status: "submitted", review: null, amount: 14 });
    const [updated] = (
      await t.db.select().from(events).where(eq(events.entityId, e.id)).orderBy(asc(events.id))
    ).slice(-1);
    expect(updated?.type).toBe("expense.updated");
    expect(updated?.payload).toMatchObject({ changed: ["amount", "status", "review", "resubmission"] });
    expect(fixed.resubmission).toMatchObject({ note: null, rejectionNote: "Wrong amount" });
  });

  it("sends a rejected expense back for review once its receipt is added", async () => {
    const e = await ok(submit(driverUser, { category: "parking", amount: 25, paidBy: "driver" }), 201);
    expect(e.resubmission).toBeNull();
    const resubmit = (h: H, body?: unknown) => send(h, "POST", `/v1/expenses/${e.id}/resubmit`, body);
    await refused(resubmit(driverUser), 409, "expense-state");
    await ok(review(owner, e.id, { decision: "reject", note: "No receipt" }));

    const doc = await ok(
      upload(driverUser, { type: "parking_receipt", links: [{ kind: "expense", id: e.id }] }),
      201,
    );
    const added = await ok(send(driverUser, "PATCH", `/v1/expenses/${e.id}`, { notes: "Paid at the lot" }));
    expect(added).toMatchObject({ status: "rejected", documentIds: [doc.id], resubmission: null });

    // Another driver's is not there; reading it is not enough to send it back.
    await refused(resubmit(otherDriverUser), 404, "not-found");
    await refused(resubmit(billing), 403, "insufficient_scope");
    await refused(resubmit(driverUser, { note: "x", amount: 1 }), 400, "validation");
    const key = { ...driverUser, "idempotency-key": `resubmit-${e.id}` };
    const back = await ok(resubmit(key, { note: "Receipt added" }));
    expect(back).toMatchObject({
      status: "submitted",
      disposition: null,
      review: null,
      payEffect: null,
      amount: 25,
      documentIds: [doc.id],
      resubmission: { note: "Receipt added", rejectionNote: "No receipt" },
    });
    // The same key answers again; without it there is nothing left to resubmit.
    expect(await ok(resubmit(key, { note: "Receipt added" }))).toEqual(back);
    await refused(resubmit(driverUser), 409, "expense-state");

    const written = await t.db.select().from(events).where(eq(events.entityId, e.id)).orderBy(asc(events.id));
    expect(written.at(-1)).toMatchObject({
      type: "expense.updated",
      payload: {
        changed: ["status", "review", "resubmission"],
        before: { status: "rejected", review: { review: { note: "No receipt" }, disposition: "rejected" } },
        after: { status: "submitted", resubmission: { note: "Receipt added" } },
      },
    });

    const approved = await ok(review(owner, e.id, { decision: "approve" }));
    expect(approved).toMatchObject({
      payEffect: { kind: "reimburse", amount: 25 },
      resubmission: { note: "Receipt added" },
    });
    await refused(resubmit(driverUser), 409, "expense-state");
    await ok(send(owner, "POST", `/v1/expenses/${e.id}/void`, { reason: "Test" }));
  });

  it("keeps a resubmitted expense from deletion, and its rejection from another driver", async () => {
    const e = await ok(submit(driverUser, { category: "supplies", amount: 40 }), 201);
    const path = `/v1/expenses/${e.id}`;
    const reject = (note: string) =>
      ok(review(owner, e.id, { decision: "reject", note, waiveDocuments: { reason: "Card record" } }));
    await reject("Personal");
    await ok(send(driverUser, "POST", `${path}/resubmit`, { note: "For the truck" }));
    await refused(send(driverUser, "DELETE", path), 409, "expense-state");
    await refused(send(owner, "DELETE", path), 409, "expense-state");
    // The next resubmission replaces the last.
    await reject("Still personal");
    const again = await ok(send(driverUser, "POST", `${path}/resubmit`));
    expect(again.resubmission).toMatchObject({ note: null, rejectionNote: "Still personal" });
    // A reviewer's edit of an approved one is not a resubmission, nor a way to delete it.
    await ok(review(owner, e.id, { decision: "approve" }));
    const reopened = await ok(send(owner, "PATCH", path, { amount: 41 }));
    expect(reopened).toMatchObject({ status: "submitted", resubmission: again.resubmission });

    const moved = await ok(send(owner, "PATCH", path, { driverId: olga.id }));
    expect(moved).toMatchObject({ driverId: olga.id, resubmission: null });
    await refused(send(owner, "DELETE", path), 409, "expense-state");
    await reject("Olga's now");
    await ok(send(owner, "PATCH", path, { driverId: dan.id }));
    const seen = await ok(send(driverUser, "GET", path));
    expect(seen).toMatchObject({ status: "submitted", review: null, resubmission: null });
    await ok(send(owner, "POST", `${path}/void`, { reason: "Test" }));
  });

  it("lets the office resubmit, with no body, and clears the waiver", async () => {
    const e = await ok(submit(driverUser, { category: "supplies", amount: 30 }), 201);
    await ok(review(owner, e.id, { decision: "reject", note: "Why?", waiveDocuments: { reason: "Lost" } }));
    const back = await ok(send(dispatcher, "POST", `/v1/expenses/${e.id}/resubmit`));
    expect(back).toMatchObject({
      status: "submitted",
      documentsWaived: null,
      resubmission: { note: null, rejectionNote: "Why?" },
    });
    await ok(send(owner, "POST", `/v1/expenses/${e.id}/void`, { reason: "Duplicate" }));
    await refused(send(owner, "POST", `/v1/expenses/${e.id}/resubmit`), 409, "expense-state");
  });

  it("sends an approved expense back for review only by a reviewer; notes and receipts keep it", async () => {
    const e = await ok(submit(driverUser, { category: "wash", amount: 60 }), 201);
    await ok(review(owner, e.id, { decision: "approve" }));
    await refused(
      send(driverUser, "PATCH", `/v1/expenses/${e.id}`, { amount: 61 }),
      403,
      "insufficient_scope",
    );
    const noted = await ok(send(driverUser, "PATCH", `/v1/expenses/${e.id}`, { notes: "Trailer wash too" }));
    expect(noted).toMatchObject({ status: "approved", notes: "Trailer wash too" });
    const reopened = await ok(send(dispatcher, "PATCH", `/v1/expenses/${e.id}`, { amount: 61 }));
    expect(reopened).toMatchObject({ status: "submitted", approvedAmount: null });
  });

  it("records an office expense approved at once with expenses:review", async () => {
    const e = await ok(
      send(owner, "POST", "/v1/expenses", {
        category: "repair",
        amount: 1850,
        paidBy: "company",
        vendor: "Shop",
        approve: {},
      }),
      201,
    );
    expect(e).toMatchObject({ status: "approved", approvedAmount: 1850, driverId: null });
    expect(e.review).toMatchObject({ reviewedBy: ownerPrincipal });
  });
});

describe("void and delete", () => {
  it("voids with a reason, and deletes only submitted expenses", async () => {
    const e = await ok(submit(driverUser, { amount: 33 }), 201);
    await ok(review(owner, e.id, { decision: "approve" }));
    await refused(send(owner, "DELETE", `/v1/expenses/${e.id}`), 409, "expense-state");
    await refused(send(owner, "POST", `/v1/expenses/${e.id}/void`, {}), 400, "validation");
    const voided = await ok(send(owner, "POST", `/v1/expenses/${e.id}/void`, { reason: "Duplicate" }));
    expect(voided).toMatchObject({ status: "voided", voided: { reason: "Duplicate" }, payEffect: null });
    await refused(send(owner, "PATCH", `/v1/expenses/${e.id}`, { amount: 1 }), 409, "expense-state");
    await refused(review(owner, e.id, { decision: "approve" }), 409, "expense-state");

    const mine = await ok(submit(driverUser, { amount: 12 }), 201);
    await refused(send(otherDriverUser, "DELETE", `/v1/expenses/${mine.id}`), 404, "not-found");
    await ok(send(driverUser, "DELETE", `/v1/expenses/${mine.id}`), 204);
    await refused(send(driverUser, "GET", `/v1/expenses/${mine.id}`), 404, "not-found");
    // The dispatcher holds no expenses:delete and did not submit it.
    const officeOne = await ok(submit(owner, { amount: 5 }), 201);
    await refused(send(dispatcher, "DELETE", `/v1/expenses/${officeOne.id}`), 403, "forbidden");
    await ok(send(owner, "DELETE", `/v1/expenses/${officeOne.id}`), 204);
  });
});

describe("reading", () => {
  it("lists a driver's own only, and the review queue for the office", async () => {
    const mine = await ok(send(driverUser, "GET", "/v1/expenses?limit=200"));
    expect((mine.items as Rec[]).every((e) => e.driverId === dan.id)).toBe(true);
    const queue = await ok(send(dispatcher, "GET", "/v1/expenses?status=submitted&limit=200"));
    expect((queue.items as Rec[]).length).toBeGreaterThan(0);
    expect((queue.items as Rec[]).every((e) => e.status === "submitted")).toBe(true);
    const billingRead = await ok(send(billing, "GET", "/v1/expenses?category=lumper"));
    expect((billingRead.items as Rec[]).length).toBeGreaterThan(0);
    await refused(
      send(billing, "POST", "/v1/expenses", { category: "fuel", amount: 1, paidBy: "company" }),
      403,
      "insufficient_scope",
    );
  });

  it("totals reviewed expenses, with pay effects for pay:read and for a driver's own", async () => {
    const q = "/v1/expenses/totals?from=2026-01-01&to=2026-12-31&groupBy=driver";
    const all = await ok(send(owner, "GET", q));
    const olgas = (all.groups as Rec[]).find((g) => g.key === olga.id);
    expect(olgas).toMatchObject({ deductions: 500, reimbursements: 0 });
    const dans = (all.groups as Rec[]).find((g) => g.key === dan.id);
    expect(dans?.reimbursements).toBe(225);
    const noPay = await ok(send(dispatcher, "GET", q));
    expect("deductions" in ((noPay.groups as Rec[])[0] ?? {})).toBe(false);
    const own = await ok(send(driverUser, "GET", q));
    expect((own.groups as Rec[]).map((g) => g.key)).toEqual([dan.id]);
    expect((own.groups as Rec[])[0]?.reimbursements).toBe(225);
  });

  it("shows approved expenses on a trip and billable ones on its load", async () => {
    const { trip, load } = await danTrip();
    const lumper = await ok(
      submit(owner, {
        category: "lumper",
        amount: 175,
        paidBy: "company",
        driverId: dan.id,
        tripId: trip.id,
        loadId: load.id,
        billable: true,
        approve: {},
      }),
      201,
    );
    const seenTrip = await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`));
    expect((seenTrip.expenses as { byCategory: Record<string, number> }).byCategory.lumper).toBe(175);
    const seenLoad = await ok(send(dispatcher, "GET", `/v1/loads/${load.id}`));
    expect(seenLoad.billableExpenses).toEqual([
      { id: lumper.id, category: "lumper", amount: 175, billed: false },
    ]);
    expect("expenses" in (await ok(send(driverUser, "GET", `/v1/trips/${trip.id}`)))).toBe(false);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/expenses");
  await expectPages(t.app, driverUser, "/v1/expenses");
});
