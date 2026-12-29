import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  adminAudit,
  expense,
  invoice,
  job,
  principal,
  setTenantSetting,
  tenantSetting,
  trackingLink,
  trackingUpdate,
} from "../../src/db/schema/index.js";
import { FEATURE_NAMES } from "../../src/features/catalog.js";
import { setFeatures } from "../../src/features/store.js";
import { STANDARD_ITEMS } from "../../src/inspections/items.js";
import { complianceScanHandler } from "../../src/notifications/jobs.js";
import { FANOUT_JOB } from "../../src/notifications/raise.js";
import { asSystem, DEFAULT_TENANT_ID, runInTenant, setFallbackTenant } from "../../src/tenancy/context.js";
import { createTenant } from "../../src/tenancy/store.js";
import { tickTenant } from "../../src/tracking/updates.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { enrol, switchTabletsOn, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A company switches off the features it has no use for
// (docs/design/feature-switches.md): writes to them are refused, their notices
// and to-dos stop, nothing is lost, and all of it is back when they are on.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const DAY = 86_400_000;
const NOBODY = "0197b6f0-0000-7000-8000-000000000000";
type H = Record<string, string>;
// biome-ignore lint/suspicious/noExplicitAny: test JSON is read loosely
type Any = any;

let t: TestApp;
let owner: H;
let dispatcher: H;
let customerId: string;
let places: string[];
let n = 0;

function send(h: H, method: string, path: string, body?: unknown) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function ok(res: Response | Promise<Response>, status = 200): Promise<Any> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return r.status === 204 ? {} : r.json();
}
async function refused(res: Response | Promise<Response>, status: number, slug: string): Promise<Any> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  const body = (await r.json()) as Any;
  expect(body.type).toBe(`${PROBLEM}${slug}`);
  return body;
}

const PATH = "/v1/settings/features";
const set = (patch: Record<string, unknown>, h = owner) => send(h, "PATCH", PATH, patch);
const allOn = () => ok(set(Object.fromEntries(FEATURE_NAMES.map((f) => [f, true]))));
const one = (body: Any, name: string) => body.features.find((f: Any) => f.name === name);
const features = async (h: H): Promise<string[]> => (await ok(send(h, "GET", "/v1/me"))).features;
const day = (k: number) => new Date(Date.now() + k * DAY).toISOString().slice(0, 10);
const kinds = async (): Promise<string[]> =>
  (await ok(send(owner, "GET", "/v1/attention?limit=100"))).items.map((i: Any) => i.kind);

const newTruck = () => ok(send(owner, "POST", "/v1/trucks", { unitNumber: `FS-${++n}` }), 201);
async function newDriver() {
  const username = `fs-drv-${++n}`;
  await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
  const [pr] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, username));
  const driver = await ok(
    send(owner, "POST", "/v1/drivers", { name: `Driver ${n}`, principalId: pr?.id }),
    201,
  );
  return { driver, username };
}
const newLoad = () =>
  ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      customerRef: `PO-${++n}`,
      stops: [
        { type: "pickup", facilityId: places[0], appointmentStart: `${day(5)}T08:00` },
        { type: "delivery", facilityId: places[1], appointmentStart: `${day(5)}T16:00` },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
async function newTrip(truckId: string, driverId: string) {
  const load = await newLoad();
  const trip = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId,
      driverId,
      stops: load.stops.map((s: Any) => ({ loadStopId: s.id })),
    }),
    201,
  );
  return { load, trip };
}

beforeAll(async () => {
  t = await testApp();
  await switchTabletsOn(t.db);
  await createUser(t, { username: "fs-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "fs-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "fs-owner")).headers;
  dispatcher = (await accessTokenFor(t, "fs-dispatcher")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Broker Co" }), 201)).id;
  places = [];
  for (const [name, lat, lng] of [
    ["Memphis DC", 35.1, -90.0],
    ["Nashville DC", 36.16, -86.78],
  ] as const) {
    const made = await ok(
      send(owner, "POST", "/v1/facilities", {
        name,
        address: { line1: "1 Main St", city: name.split(" ")[0], state: "TN" },
        lat,
        lng,
        timezone: "America/Chicago",
      }),
      201,
    );
    places.push(made.id);
  }
});
afterAll(async () => {
  setFallbackTenant(DEFAULT_TENANT_ID);
  await t?.stop();
});

afterEach(async () => {
  await allOn();
});

describe("the switches", () => {
  it("has everything on for a company that chose nothing, and only administrators see the settings", async () => {
    const all = await ok(send(owner, "GET", PATH));
    expect(all.features.map((f: Any) => f.name)).toEqual(FEATURE_NAMES);
    expect(all.features.every((f: Any) => f.on && f.offSince === null)).toBe(true);
    expect(one(all, "receivables")).toMatchObject({
      needs: ["invoicing"],
      neededBy: ["factoring", "carrier_statements"],
    });
    expect(await features(dispatcher)).toEqual(FEATURE_NAMES);
    await refused(send(dispatcher, "GET", PATH), 403, "insufficient_scope");
    await refused(set({ ifta: false }, dispatcher), 403, "insufficient_scope");
    await refused(set({ iftaa: false }), 400, "validation");
    await refused(set({ ifta: "off" }), 400, "validation");
  });

  it("switches those named, keeps the time of one already off, and is audited", async () => {
    const first = await ok(set({ ifta: false, scale_tickets: false }));
    const since = one(first, "ifta").offSince;
    expect(one(first, "ifta").on).toBe(false);
    expect(Date.parse(since)).toBeGreaterThan(Date.now() - 60_000);
    const again = await ok(set({ ifta: false, scale_tickets: true }));
    expect(one(again, "ifta").offSince).toBe(since);
    expect(one(again, "scale_tickets")).toMatchObject({ on: true, offSince: null });
    expect(await features(dispatcher)).toEqual(FEATURE_NAMES.filter((f) => f !== "ifta"));
    const rows = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "tenant features set"));
    expect(rows.map((r) => (r.detail as Any).features)).toContainEqual({ ifta: false, scale_tickets: true });
    await allOn();
  });

  it("refuses a feature without what it needs, and then changes nothing", async () => {
    const problem = await refused(set({ tracking: false, invoicing: false }), 409, "feature-needed");
    expect(problem.detail).toContain("invoicing");
    expect(await features(owner)).toEqual(FEATURE_NAMES);
    const off = {
      invoicing: false,
      receivables: false,
      factoring: false,
      carrier_statements: false,
      accounting: false,
    };
    await ok(set(off));
    await refused(set({ receivables: true }), 409, "feature-needed");
    await ok(set({ receivables: true, invoicing: true }));
    await allOn();
  });

  it("keeps two changes at once from leaving one that does not fit", async () => {
    await ok(set({ ifta: false, carrier_statements: false }));
    const answers = await Promise.all([set({ ifta: true }), set({ expenses: false })]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    await allOn();
  });

  it("does not switch factoring off while a customer's invoices go to a factor", async () => {
    await ok(
      send(owner, "POST", "/v1/factors", {
        name: "Factor",
        remitTo: { name: "Lockbox", line1: "PO Box 1", city: "Dallas", state: "TX", postalCode: "75261" },
        email: "schedules@factor.example",
        advanceRate: 90,
        feePercent: 3,
        reservePercent: 7,
        recourseDays: 90,
      }),
      201,
    );
    await ok(send(owner, "PUT", `/v1/customers/${customerId}/factoring`, { mode: "factored" }));
    await refused(set({ factoring: false }), 409, "feature-in-use");
    await ok(send(owner, "PUT", `/v1/customers/${customerId}/factoring`, { mode: "direct" }));
    await ok(set({ factoring: false }));
    await refused(
      send(owner, "PUT", `/v1/customers/${customerId}/factoring`, { mode: "factored" }),
      403,
      "feature-off",
    );
    await allOn();
  });
});

describe("a feature that is off", () => {
  it("takes no writes, can still be read, and is all there again", async () => {
    const truck = await newTruck();
    const cost = { category: "parking", amount: 5, paidBy: "company", truckId: truck.id };
    const kept = await ok(send(owner, "POST", "/v1/expenses", cost), 201);
    await ok(set({ expenses: false, carrier_statements: false, ifta: false }));
    const problem = await refused(send(owner, "POST", "/v1/expenses", cost), 403, "feature-off");
    expect(problem.feature).toBe("expenses");
    await refused(send(owner, "PATCH", `/v1/expenses/${kept.id}`, { amount: 6 }), 403, "feature-off");
    // Whoever is not signed in learns nothing of what the company uses.
    await refused(send({}, "POST", "/v1/expenses", cost), 401, "unauthenticated");
    expect((await ok(send(owner, "GET", `/v1/expenses/${kept.id}`))).amount).toBe(5);
    expect((await ok(send(owner, "GET", "/v1/expenses"))).items).toHaveLength(1);
    // The core goes on.
    await newLoad();
    const ticket = { truckId: truck.id, grossLbs: 70_000 };
    await refused(
      send(owner, "POST", "/v1/scale-tickets", { ...ticket, fee: { amount: 14.5, paidBy: "company" } }),
      403,
      "feature-off",
    );
    await ok(send(owner, "POST", "/v1/scale-tickets", ticket), 201);
    await allOn();
    expect((await ok(send(owner, "PATCH", `/v1/expenses/${kept.id}`, { amount: 6 }))).amount).toBe(6);
    expect(await t.db.select().from(expense)).toHaveLength(1);
  });

  it("puts nothing on the needs-attention list, and its notices wait", async () => {
    const truck = await newTruck();
    const { driver, username } = await newDriver();
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driver.id] }));
    const defect = await ok(
      send((await accessTokenFor(t, username)).headers, "POST", "/v1/me/defects", {
        truckId: truck.id,
        category: "brakes",
        description: "Pads worn",
      }),
      201,
    );
    const paper = (expiresOn: string) =>
      ok(
        send(owner, "POST", "/v1/compliance/records", {
          kind: "filing",
          type: "hvut_2290",
          truckId: truck.id,
          expiresOn,
        }),
        201,
      );
    const [due, next] = [await paper(day(7)), await paper(day(8))];
    expect(await kinds()).toEqual(expect.arrayContaining(["defect_open", "compliance_expiring"]));
    const off = await ok(set({ maintenance: false, inspections: false, compliance: false }));
    expect(one(off, "maintenance").unfinished).toEqual([{ what: "defects_open", count: 1 }]);
    const left = await kinds();
    expect(left).not.toContain("defect_open");
    expect(left).not.toContain("compliance_expiring");
    // Past the hour the scan waits for, whenever the test runs.
    const scan = async (ahead = 0) => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${day(ahead)}T18:00:00Z`) });
      try {
        await complianceScanHandler(t.db, t.config.notifications).run({}, {} as Any);
      } finally {
        vi.useRealTimers();
      }
    };
    const told = async (id: string) =>
      (await t.db.select().from(job).where(eq(job.kind, FANOUT_JOB))).filter((j) => {
        const p = j.payload as Any;
        return p.type === "compliance.expiring" && p.entity.id === id;
      });
    await scan();
    expect(await told(due.id)).toEqual([]);
    await allOn();
    expect(await kinds()).toEqual(expect.arrayContaining(["defect_open", "compliance_expiring"]));
    // On again, the next day's notice is sent; the one that fell while off is not.
    await scan(1);
    expect(await told(next.id)).toHaveLength(1);
    expect(await told(due.id)).toEqual([]);
    await ok(send(owner, "GET", `/v1/maintenance/defects/${defect.id}`));
  });

  it("does not hold a trip back for a lapsed paper nobody keeps", async () => {
    const truck = await newTruck();
    const { driver } = await newDriver();
    await ok(
      send(owner, "POST", "/v1/compliance/records", {
        kind: "filing",
        type: "hvut_2290",
        truckId: truck.id,
        expiresOn: day(-3),
      }),
      201,
    );
    const { trip } = await newTrip(truck.id, driver.id);
    const dispatch = () => send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`);
    const before = await dispatch();
    if (before.status === 200) {
      expect(((await before.json()) as Any).warnings.join()).toMatch(/2290|HVUT/i);
      await ok(send(dispatcher, "DELETE", `/v1/trips/${trip.id}/dispatch`));
    } else expect(before.status).toBe(409);
    await ok(set({ compliance: false }));
    expect((await ok(dispatch())).warnings ?? []).toEqual([]);
    // A licence that ran out is no compliance record, and stops it as before.
    await ok(send(dispatcher, "DELETE", `/v1/trips/${trip.id}/dispatch`));
    await ok(send(owner, "PATCH", `/v1/trucks/${truck.id}`, { registrationExpiresOn: day(-3) }));
    await refused(dispatch(), 409, "compliance-expired");
    await allOn();
  });

  it("is off on the truck's tablet too, whatever the tablet's own switches say", async () => {
    const truck = await newTruck();
    const made = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, made.device.id, made.secret);
    const weigh = () => send(headers, "POST", "/v1/scale-tickets", { grossLbs: 70_000 });
    await ok(weigh(), 201);
    await ok(set({ scale_tickets: false }));
    const me = await ok(send(headers, "GET", "/v1/me"));
    expect(me.features).not.toContain("scale_tickets");
    expect(JSON.stringify(me)).not.toContain("scale-tickets:write");
    expect((await weigh()).status).toBe(403);
    await allOn();
    await ok(weigh(), 201);
  });

  it("still takes an inspection signed before it was off, and none signed after", async () => {
    const truck = await newTruck();
    const { driver, username } = await newDriver();
    const h = (await accessTokenFor(t, username)).headers;
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driver.id] }));
    const report = (at: number) => ({
      submissionId: randomUUID(),
      kind: "post_trip",
      truckId: truck.id,
      inspectedAt: new Date(at).toISOString(),
      signedName: "Pat Driver",
      truck: { items: STANDARD_ITEMS.truck.map((i) => ({ key: i.key, result: "ok" })) },
    });
    const signedBefore = Date.now() - 1_000;
    await ok(set({ inspections: false }));
    await refused(send(h, "POST", "/v1/me/inspections", report(Date.now())), 403, "feature-off");
    await ok(send(h, "POST", "/v1/me/inspections", report(signedBefore)), 201);
    await allOn();
  });

  it("pauses every tracking link and sends no backlog when it is on again", async () => {
    const tick = () => tickTenant(t.db, { config: t.config }, new Date());
    await tick();
    const truck = await newTruck();
    const { driver } = await newDriver();
    const { load, trip } = await newTrip(truck.id, driver.id);
    await ok(send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking`, { enabled: true }));
    const link = await ok(
      send(dispatcher, "POST", `/v1/loads/${load.id}/tracking/links`, { kind: "link", label: "Portal" }),
      201,
    );
    const open = () => send({}, "GET", `/v1/tracking/${String(link.url).split("/").pop()}`);
    await ok(open());
    // Written before the switch and not emailed yet.
    const [row] = await t.db.select().from(trackingLink).where(eq(trackingLink.loadId, load.id));
    const [old] = await t.db
      .insert(trackingUpdate)
      .values({ loadId: load.id, type: "check_call", occurredAt: new Date(), detail: {} })
      .returning();
    await ok(set({ tracking: false }));
    expect((await ok(open())).state).toBe("paused");
    await refused(
      send(dispatcher, "POST", `/v1/loads/${load.id}/tracking/links`, { kind: "link", label: "Portal" }),
      403,
      "feature-off",
    );
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    await tick();
    await allOn();
    await tick();
    const written = await t.db.select().from(trackingUpdate).where(eq(trackingUpdate.loadId, load.id));
    expect(written.map((u) => u.id)).toEqual([old?.id]);
    const [now] = await t.db
      .select()
      .from(trackingLink)
      .where(eq(trackingLink.id, row?.id as string));
    expect(now?.updatesThrough).toBe(old?.id);
    // The same link again.
    expect((await ok(open())).state).not.toBe("paused");
  });
});

describe("what is under way when a feature is switched off", () => {
  const report = (truckId: string, driverId: string, at: number) => ({
    driverId,
    submissionId: randomUUID(),
    kind: "post_trip",
    truckId,
    inspectedAt: new Date(at).toISOString(),
    signedName: "Pat Driver",
    truck: { items: STANDARD_ITEMS.truck.map((i) => ({ key: i.key, result: "ok" })) },
  });

  it("takes a tablet's report and review signed before it, and nothing else from it", async () => {
    const truck = await newTruck();
    const { driver } = await newDriver();
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driver.id] }));
    const made = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, made.device.id, made.secret);
    const first = await ok(
      send(headers, "POST", "/v1/me/inspections", report(truck.id, driver.id, Date.now() - 60_000)),
      201,
    );
    const signed = Date.now() - 1_000;
    await ok(set({ inspections: false, maintenance: false }));
    const later = await ok(
      send(headers, "POST", "/v1/me/inspections", report(truck.id, driver.id, signed)),
      201,
    );
    expect(later.id).not.toBe(first.id);
    await refused(
      send(headers, "POST", "/v1/me/inspections", report(truck.id, driver.id, Date.now())),
      403,
      "feature-off",
    );
    const review = (at: number) =>
      send(headers, "POST", `/v1/me/inspections/${first.id}/review`, {
        driverId: driver.id,
        signedName: "Pat Driver",
        reviewedAt: new Date(at).toISOString(),
      });
    // Judged on its own merits, not refused for the switch.
    const text = await (await review(signed)).text();
    expect(text).not.toContain("feature-off");
    await refused(review(Date.now()), 403, "feature-off");
    expect((await send(headers, "POST", "/v1/me/defects", { truckId: truck.id })).status).toBe(403);
    // One never chosen to make reports makes none.
    await ok(set({ inspections: true, maintenance: true }));
    await ok(send(owner, "PATCH", `/v1/trucks/${truck.id}/tablet-settings`, { inspections: false }));
    await ok(set({ inspections: false }));
    await refused(
      send(headers, "POST", "/v1/me/inspections", report(truck.id, driver.id, signed)),
      403,
      "tablet-feature-off",
    );
    await allOn();
  });

  it("lets an invoiced load be put right, and lists a part-paid invoice as overdue", async () => {
    const truck = await newTruck();
    const { driver } = await newDriver();
    const { load, trip } = await newTrip(truck.id, driver.id);
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    for (const s of trip.stops)
      await ok(
        send(dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, {
          actualArrival: new Date(Date.now() - 1_000).toISOString(),
          actualDeparture: new Date(Date.now() - 500).toISOString(),
        }),
      );
    const inv = await ok(send(owner, "POST", "/v1/invoices", { loadIds: [load.id] }), 201);
    await t.db
      .update(invoice)
      .set({ dueOn: day(-5), invoicedOn: day(-35) })
      .where(eq(invoice.id, inv.id));
    await ok(
      send(owner, "POST", "/v1/payments", {
        customerId,
        amount: 400,
        receivedOn: day(-1),
        method: "check",
        applications: [{ invoiceId: inv.id, amount: 400 }],
      }),
      201,
    );
    expect(await kinds()).toContain("invoice_short_paid");
    const off = await ok(set({ receivables: false, factoring: false, carrier_statements: false }));
    expect(one(off, "receivables").unfinished).toEqual([{ what: "invoices_unpaid", count: 1 }]);
    const left = await kinds();
    expect(left).toContain("invoice_overdue");
    expect(left).not.toContain("invoice_short_paid");
    const paid = (await ok(send(owner, "GET", "/v1/payments"))).items[0];
    await ok(set({ invoicing: false, accounting: false }));
    await ok(send(owner, "POST", `/v1/payments/${paid.id}/void`, { reason: "Entered twice" }));
    await ok(send(owner, "POST", `/v1/invoices/${inv.id}/void`, { reason: "Load redone" }));
    await refused(send(owner, "POST", "/v1/invoices", { loadIds: [load.id] }), 403, "feature-off");
    await allOn();
  });

  it("keeps factoring on while an open invoice tells the customer to pay a factor", async () => {
    const truck = await newTruck();
    const { driver } = await newDriver();
    const { load, trip } = await newTrip(truck.id, driver.id);
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    for (const s of trip.stops)
      await ok(
        send(dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, {
          actualArrival: new Date(Date.now() - 1_000).toISOString(),
          actualDeparture: new Date(Date.now() - 500).toISOString(),
        }),
      );
    const factorId = (await ok(send(owner, "GET", "/v1/factors"))).items[0].id;
    const mode = (m: string) =>
      send(owner, "PUT", `/v1/customers/${customerId}/factoring`, {
        mode: m,
        ...(m === "factored" ? { factorId } : {}),
      });
    await ok(mode("factored"));
    const inv = await ok(send(owner, "POST", "/v1/invoices", { loadIds: [load.id] }), 201);
    expect(inv.factorId).not.toBeNull();
    await ok(mode("direct"));
    const held = await refused(set({ factoring: false }), 409, "feature-in-use");
    expect(held.detail).toContain("open invoice");
    await ok(send(owner, "PUT", `/v1/invoices/${inv.id}/factoring`, { factorId: null }));
    await ok(set({ factoring: false }));
    await refused(
      send(owner, "PUT", `/v1/invoices/${inv.id}/factoring`, { factorId: NOBODY }),
      403,
      "feature-off",
    );
    await allOn();
    // At once, never both.
    for (let i = 0; i < 15; i++) {
      const [a, b] = await Promise.all([mode("factored"), set({ factoring: false })]);
      expect([a.status, b.status], `try ${i}`).not.toEqual([200, 200]);
      await allOn();
      await ok(mode("direct"));
    }
  });

  it("answers a repeated request as it did, and keeps the core of what has two sides", async () => {
    const truck = await newTruck();
    const { driver } = await newDriver();
    const { trip } = await newTrip(truck.id, driver.id);
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    const cost = { category: "parking", amount: 7, paidBy: "company", truckId: truck.id };
    const keyed = (key: string) => send({ ...owner, "Idempotency-Key": key }, "POST", "/v1/expenses", cost);
    const kept = await ok(keyed("fs-key-1"), 201);
    await ok(
      set({
        expenses: false,
        carrier_statements: false,
        ifta: false,
        hours_of_service: false,
        driver_pay: false,
      }),
    );
    expect((await ok(keyed("fs-key-1"), 201)).id).toBe(kept.id);
    await refused(keyed("fs-key-2"), 403, "feature-off");
    const call = await ok(
      send(dispatcher, "POST", `/v1/trips/${trip.id}/check-calls`, {
        status: "en_route",
        hours: { status: "driving", driveMinutes: 300, windowMinutes: 400, cycleMinutes: 2000 },
      }),
      201,
    );
    expect(call.hours ?? null).toBeNull();
    const terminal = { name: "Yard", timezone: "America/Chicago" };
    const paySchedule = { frequency: "weekly", anchor: "2026-12-06", payDayOffsetDays: 6 };
    const withPay = await send(owner, "POST", "/v1/terminals", { ...terminal, paySchedule });
    expect(withPay.status, await withPay.clone().text()).toBe(403);
    await ok(send(owner, "POST", "/v1/terminals", { ...terminal, paySchedule: null }), 201);
    await allOn();
  });
});

describe("from the host", () => {
  it("lists and sets one tenant's switches, and no other's", async () => {
    const other = await asSystem(() => createTenant(t.db, { slug: "other", name: "Other" }));
    const run = async (argv: string[]) => {
      try {
        return await cli(t, ["--tenant", "other", ...argv]);
      } finally {
        setFallbackTenant(DEFAULT_TENANT_ID);
      }
    };
    expect((await run(["tenant", "features", "set", "ifta=off", "tracking=off"])).code).toBe(0);
    // Again: the same.
    expect((await run(["tenant", "features", "set", "ifta=off", "tracking=off"])).code).toBe(0);
    const listed = await run(["tenant", "features", "list", "--json"]);
    expect(
      listed
        .json()
        .features.filter((f: Any) => !f.on)
        .map((f: Any) => f.name),
    ).toEqual(["ifta", "tracking"]);
    expect((await run(["tenant", "features", "set", "ifta=maybe"])).code).not.toBe(0);
    expect((await run(["tenant", "features", "set", "iftaa=off"])).code).not.toBe(0);
    expect((await run(["tenant", "features", "set", "expenses=off", "ifta=on"])).code).not.toBe(0);
    expect(await features(owner)).toEqual(FEATURE_NAMES);
    await runInTenant(other.id, async () => {
      const rows = await t.db.select().from(tenantSetting).where(eq(tenantSetting.key, "features"));
      expect(Object.keys(rows[0]?.value as object).sort()).toEqual(["ifta", "tracking"]);
    });
  });

  it("reads a stored value it does not know as everything on", async () => {
    await t.db.transaction((tx) => setTenantSetting(tx, "features", { teleport: day(0), ifta: "soon" }));
    expect(await features(owner)).toEqual(FEATURE_NAMES);
    await t.db.transaction((tx) => setFeatures(tx, { ifta: false }));
    expect(await features(owner)).not.toContain("ifta");
    await allOn();
    await refused(send(owner, "DELETE", `/v1/expenses/${NOBODY}`), 404, "not-found");
  });
});
