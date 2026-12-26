import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events, notification } from "../../src/db/schema/index.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { fanoutHandler } from "../../src/notifications/fanout.js";
import { scanCompliance } from "../../src/notifications/jobs.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Permits, filings and insurance policies (decisions PI1-PI15): one record
// for each paper, its status derived, renewals as new records, and dispatch
// refusing or warning on what bears on the trip.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let runner: JobRunner;
let owner: H;
let dispatcher: H;
let safety: H;
let driverUser: H;
let customerId: string;
let tnPickup: string;
let kyDelivery: string;
let n = 0;

const quiet = { log() {}, warn() {}, error() {} };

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
  const body = (await r.json()) as { type: string };
  expect(body.type).toBe(`${PROBLEM}${slug}`);
  return body as Rec & { type: string };
}

const PDF = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");
const DAY_MS = 86_400_000;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const days = (k: number) => ymd(new Date(Date.now() + k * DAY_MS));

const record = (h: H, body: Record<string, unknown>) => send(h, "POST", "/v1/compliance/records", body);

async function newTruck() {
  n += 1;
  return ok(send(owner, "POST", "/v1/trucks", { unitNumber: `CR-${n}` }), 201);
}
async function newDriver() {
  n += 1;
  return ok(send(owner, "POST", "/v1/drivers", { name: `Compliance driver ${n}` }), 201);
}

// A planned trip from Tennessee to Kentucky, ten days out.
async function trip(truckId: string, driverId: string, appointment = days(10)) {
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: tnPickup, appointmentStart: `${appointment}T08:00` },
        { type: "delivery", facilityId: kyDelivery, appointmentStart: `${appointment}T16:00` },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
  return ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId,
      driverId,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
}
const dispatch = (id: string) => send(dispatcher, "PUT", `/v1/trips/${id}/dispatch`);
const undispatch = (id: string) => ok(send(dispatcher, "DELETE", `/v1/trips/${id}/dispatch`));

beforeAll(async () => {
  t = await testApp();
  const builtin = t.builtin;
  runner = createJobRunner({
    db: t.db,
    log: quiet,
    handlers: [
      fanoutHandler(t.db, {
        config: t.config.notifications,
        ...(builtin ? { entitlement: (tx, id) => builtin.entitlement(tx, id) } : {}),
      }),
    ],
  });
  await createUser(t, { username: "cr-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "cr-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "cr-safety", password: PASSWORD, roles: ["safety"] });
  await createUser(t, { username: "cr-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "cr-owner")).headers;
  dispatcher = (await accessTokenFor(t, "cr-dispatcher")).headers;
  safety = (await accessTokenFor(t, "cr-safety")).headers;
  driverUser = (await accessTokenFor(t, "cr-driver")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Compliance Shipper" }), 201)).id;
  const place = async (name: string, state: string, city: string, tz: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city, state },
          lat: 36,
          lng: -86,
          timezone: tz,
        }),
        201,
      )
    ).id;
  tnPickup = await place("Compliance pickup", "TN", "Nashville", "America/Chicago");
  kyDelivery = await place("Compliance delivery", "KY", "Louisville", "America/New_York");
});
afterAll(async () => {
  await t?.stop();
});

describe("records", () => {
  it("lists the catalog and refuses a type, holder or field the kind does not take", async () => {
    const types = await ok(send(dispatcher, "GET", "/v1/compliance/types"));
    const items = types.items as Rec[];
    expect(items.find((i) => i.type === "kyu")).toMatchObject({ kind: "permit", requiredIn: "KY" });
    expect(items.find((i) => i.type === "ucr")).toMatchObject({ kind: "filing", enforcement: "block" });

    const truck = await newTruck();
    await refused(record(safety, { kind: "permit", type: "ucr" }), 400, "validation");
    await refused(record(safety, { kind: "filing", type: "ucr", truckId: truck.id }), 400, "validation");
    await refused(record(safety, { kind: "filing", type: "hvut_2290" }), 400, "validation");
    await refused(
      record(safety, { kind: "permit", type: "kyu", truckId: truck.id, premium: 10 }),
      400,
      "validation",
    );
    await refused(record(safety, { kind: "permit", type: "other" }), 400, "validation");
    await refused(
      record(safety, { kind: "permit", type: "kyu", truckId: crypto.randomUUID() }),
      422,
      "link-unavailable",
    );
    await refused(
      record(safety, { kind: "filing", type: "ucr", validFrom: days(5), expiresOn: days(1) }),
      400,
      "validation",
    );
    // Dispatchers read; they do not write. Drivers do neither here.
    await refused(record(dispatcher, { kind: "filing", type: "scac" }), 403, "insufficient_scope");
    await refused(send(driverUser, "GET", "/v1/compliance/records"), 403, "insufficient_scope");
  });

  it("records an insurance policy with its coverages and documents", async () => {
    const form = new FormData();
    form.set("metadata", JSON.stringify({ type: "insurance" }));
    form.append("page", new Blob([PDF as Uint8Array<ArrayBuffer>]), "certificate.pdf");
    const doc = await ok(t.app.request("/v1/documents", { method: "POST", headers: owner, body: form }), 201);
    const policy = await ok(
      record(safety, {
        kind: "insurance",
        type: "auto_liability",
        number: "AL-100",
        issuer: "Acme Mutual",
        validFrom: days(-200),
        expiresOn: days(165),
        agentName: "Pat Agent",
        agentEmail: "agent@example.com",
        premium: 12000.5,
        fmcsaFiling: true,
        coverages: [
          { type: "auto_liability", limit: 1_000_000, deductible: 1000 },
          { type: "motor_truck_cargo", limit: 100_000 },
        ],
        documentIds: [doc.id],
      }),
      201,
    );
    expect(policy).toMatchObject({
      kind: "insurance",
      label: "Auto liability",
      holder: { kind: "company", id: null, label: "Company" },
      status: "active",
      carryInCab: true,
      enforcement: "block",
      insurance: {
        agentName: "Pat Agent",
        premium: 12000.5,
        fmcsaFiling: true,
        coverages: [
          { type: "auto_liability", limit: 1_000_000, aggregate: null, deductible: 1000 },
          { type: "motor_truck_cargo", limit: 100_000, aggregate: null, deductible: null },
        ],
      },
    });
    expect(policy.documentIds).toEqual([doc.id]);
    const read = await ok(send(dispatcher, "GET", `/v1/compliance/records/${policy.id}`));
    expect(read.number).toBe("AL-100");
    const listed = await ok(send(dispatcher, "GET", "/v1/compliance/records?kind=insurance"));
    expect((listed.items as Rec[]).map((r) => r.id)).toContain(policy.id);
  });

  it("derives status from the dates and tells the change in its event", async () => {
    const driver = await newDriver();
    const twic = await ok(
      record(safety, {
        kind: "permit",
        type: "twic",
        driverId: driver.id,
        number: "T1",
        expiresOn: days(10),
      }),
      201,
    );
    expect(twic).toMatchObject({ status: "expiring", holder: { kind: "driver", id: driver.id } });
    const later = await ok(
      send(safety, "PATCH", `/v1/compliance/records/${twic.id}`, { expiresOn: days(400) }),
    );
    expect(later.status).toBe("active");
    const [ev] = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, twic.id), eq(events.type, "compliance_record.updated")));
    expect(ev?.payload).toMatchObject({ changed: ["expiresOn"], before: { expiresOn: days(10) } });
    const pending = await ok(
      record(safety, { kind: "filing", type: "scac", number: "ABCD", validFrom: days(3) }),
      201,
    );
    expect(pending.status).toBe("pending");
    const archived = await ok(
      send(safety, "PATCH", `/v1/compliance/records/${pending.id}`, { archived: true }),
    );
    expect(archived).toMatchObject({ archived: true, status: "archived" });
    const live = await ok(send(safety, "GET", "/v1/compliance/records?type=scac"));
    expect((live.items as Rec[]).some((r) => r.id === pending.id)).toBe(false);
    const any = await ok(send(safety, "GET", "/v1/compliance/records?type=scac&archived=any"));
    expect((any.items as Rec[]).some((r) => r.id === pending.id)).toBe(true);
  });

  it("renews into a new record and keeps the old one as history", async () => {
    const truck = await newTruck();
    const old = await ok(
      record(safety, {
        kind: "filing",
        type: "hvut_2290",
        truckId: truck.id,
        number: "S1-2025",
        validFrom: days(-400),
        expiresOn: days(-35),
      }),
      201,
    );
    expect(old.status).toBe("expired");
    const next = await ok(
      send(safety, "POST", `/v1/compliance/records/${old.id}/renew`, {
        expiresOn: days(330),
        number: "S1-2026",
      }),
      201,
    );
    expect(next).toMatchObject({
      renewedFromId: old.id,
      validFrom: days(-34),
      number: "S1-2026",
      holder: { kind: "truck", id: truck.id },
      status: "active",
    });
    const was = await ok(send(safety, "GET", `/v1/compliance/records/${old.id}`));
    expect(was).toMatchObject({ status: "renewed", renewedById: next.id });
    await refused(
      send(safety, "POST", `/v1/compliance/records/${old.id}/renew`, {}),
      409,
      "compliance-state",
    );
    const byStatus = await ok(
      send(safety, "GET", `/v1/compliance/records?truckId=${truck.id}&status=renewed`),
    );
    expect((byStatus.items as Rec[]).map((r) => r.id)).toEqual([old.id]);
  });

  it("answers 409 when a restored renewal would be a second live one", async () => {
    const first = await ok(
      record(safety, { kind: "filing", type: "scac", number: "R1", expiresOn: days(20) }),
      201,
    );
    const a = await ok(
      send(safety, "POST", `/v1/compliance/records/${first.id}/renew`, { expiresOn: days(400) }),
      201,
    );
    await ok(send(safety, "PATCH", `/v1/compliance/records/${a.id}`, { archived: true }));
    await ok(send(safety, "POST", `/v1/compliance/records/${first.id}/renew`, { expiresOn: days(401) }), 201);
    await refused(
      send(safety, "PATCH", `/v1/compliance/records/${a.id}`, { archived: false }),
      409,
      "compliance-state",
    );
    // A dated paper renews to a dated one, and other keeps its name.
    const named = await ok(
      record(safety, { kind: "permit", type: "other", name: "Yard pass", expiresOn: days(3) }),
      201,
    );
    await refused(send(safety, "POST", `/v1/compliance/records/${named.id}/renew`, {}), 400, "validation");
    await refused(
      send(safety, "POST", `/v1/compliance/records/${named.id}/renew`, { expiresOn: days(30), name: null }),
      400,
      "validation",
    );
    const renamed = await ok(
      send(safety, "POST", `/v1/compliance/records/${named.id}/renew`, {
        expiresOn: days(30),
        name: "Yard pass 2",
      }),
      201,
    );
    expect(renamed.renewedFromId).toBe(named.id);
  });
});

describe("dispatch", () => {
  it("refuses a trip while a blocking filing has run out, and lets it go once renewed", async () => {
    const truck = await newTruck();
    const driver = await newDriver();
    const planned = await trip(truck.id, driver.id);
    const ucr = await ok(
      record(safety, { kind: "filing", type: "ucr", validFrom: days(-400), expiresOn: days(-1) }),
      201,
    );
    const problem = await refused(dispatch(planned.id), 409, "compliance-expired");
    expect((problem.expired as Rec[]).map((e) => e.item)).toContain("UCR registration");
    const renewed = await ok(
      send(safety, "POST", `/v1/compliance/records/${ucr.id}/renew`, { expiresOn: days(365) }),
      201,
    );
    expect(renewed.validFrom).toBe(days(0));
    const dispatched = await ok(dispatch(planned.id));
    // Stops in Kentucky with no KYU on file for the truck: a warning only.
    expect((dispatched.warnings as string[]).join(" ")).toMatch(/KY.*Kentucky KYU/);
    await undispatch(planned.id);

    // Once the truck has its KYU, and a warn-only paper ran out, that is said instead.
    await ok(record(safety, { kind: "permit", type: "kyu", truckId: truck.id, number: "KYU-1" }), 201);
    await ok(
      record(safety, { kind: "permit", type: "port_access", truckId: truck.id, expiresOn: days(-3) }),
      201,
    );
    const again = await ok(dispatch(planned.id));
    const said = (again.warnings as string[]).join(" ");
    expect(said).not.toMatch(/Kentucky KYU/);
    expect(said).toMatch(/Port access registration ran out/);
    await undispatch(planned.id);
  });

  it("warns of a policy that runs out before the last stop and a trip permit that starts late", async () => {
    const truck = await newTruck();
    const driver = await newDriver();
    await ok(record(safety, { kind: "permit", type: "kyu", truckId: truck.id }), 201);
    await ok(
      record(safety, { kind: "insurance", type: "physical_damage", truckId: truck.id, expiresOn: days(5) }),
      201,
    );
    const planned = await trip(truck.id, driver.id, days(12));
    await ok(
      record(safety, {
        kind: "permit",
        type: "oversize_overweight",
        truckId: truck.id,
        tripId: planned.id,
        validFrom: days(13),
        expiresOn: days(14),
      }),
      201,
    );
    const dispatched = await ok(dispatch(planned.id));
    const said = (dispatched.warnings as string[]).join(" ");
    expect(said).toMatch(/Physical damage runs out on .* before the last appointment/);
    expect(said).toMatch(/Oversize\/overweight permit for this trip starts on/);
    await undispatch(planned.id);
  });

  it("does not let a permit for another trip, or an archived one, count", async () => {
    const truck = await newTruck();
    const driver = await newDriver();
    const lapsed = await ok(
      record(safety, { kind: "filing", type: "hvut_2290", truckId: truck.id, expiresOn: days(-2) }),
      201,
    );
    const planned = await trip(truck.id, driver.id);
    await refused(dispatch(planned.id), 409, "compliance-expired");
    await ok(send(safety, "PATCH", `/v1/compliance/records/${lapsed.id}`, { archived: true }));
    await ok(dispatch(planned.id));
    await undispatch(planned.id);
  });
});

describe("dispatch, the same paper", () => {
  it("counts a company-held paper for a truck's, and a package policy's coverage line", async () => {
    const truck = await newTruck();
    const driver = await newDriver();
    await ok(record(safety, { kind: "permit", type: "kyu", truckId: truck.id }), 201);
    await ok(
      record(safety, { kind: "filing", type: "ifta_license", truckId: truck.id, expiresOn: days(-4) }),
      201,
    );
    const lapsedPolicy = await ok(
      record(safety, {
        kind: "insurance",
        type: "reefer_breakdown",
        truckId: truck.id,
        enforcement: "block",
        expiresOn: days(-4),
      }),
      201,
    );
    const planned = await trip(truck.id, driver.id);
    const problem = await refused(dispatch(planned.id), 409, "compliance-expired");
    expect((problem.expired as Rec[]).map((e) => e.item).sort()).toEqual([
      "IFTA license",
      "Reefer breakdown",
    ]);
    // The company's own IFTA license, and a package policy with a liability line.
    await ok(record(safety, { kind: "filing", type: "ifta_license", expiresOn: days(300) }), 201);
    await ok(
      record(safety, {
        kind: "insurance",
        type: "umbrella",
        expiresOn: days(300),
        coverages: [{ type: "umbrella" }, { type: "reefer_breakdown", limit: 50_000 }],
      }),
      201,
    );
    await ok(dispatch(planned.id));
    await undispatch(planned.id);
    const now = await ok(send(safety, "GET", `/v1/compliance/records/${lapsedPolicy.id}`));
    expect(now.status).toBe("renewed");
  });

  it("does not warn of a paper good through the last appointment's day", async () => {
    const truck = await newTruck();
    const driver = await newDriver();
    await ok(record(safety, { kind: "permit", type: "kyu", truckId: truck.id, expiresOn: days(10) }), 201);
    const planned = await trip(truck.id, driver.id, days(10));
    const dispatched = await ok(dispatch(planned.id));
    expect(((dispatched.warnings as string[] | undefined) ?? []).join(" ")).not.toMatch(/Kentucky KYU/);
    await undispatch(planned.id);
  });

  it("refuses a truck's trip permit naming another truck's trip", async () => {
    const a = await newTruck();
    const b = await newTruck();
    const planned = await trip(b.id, (await newDriver()).id);
    await refused(
      record(safety, { kind: "permit", type: "trip_permit", truckId: a.id, tripId: planned.id }),
      422,
      "link-unavailable",
    );
  });
});

describe("scan", () => {
  it("tells compliance readers a record is about to run out, once a day", async () => {
    const rec = await ok(
      record(safety, { kind: "filing", type: "hazmat_registration", number: "HM-9", expiresOn: days(7) }),
      201,
    );
    await ok(send(safety, "GET", "/v1/notifications"));
    await ok(send(owner, "GET", "/v1/notifications"));
    const now = new Date(`${ymd(new Date())}T18:00:00Z`);
    expect(await scanCompliance(t.db, t.config.notifications, now)).toBeGreaterThan(0);
    expect(await scanCompliance(t.db, t.config.notifications, now)).toBe(0);
    while (await runner.runOnce()) {}
    const rows = await t.db.select().from(notification).where(eq(notification.entityId, rec.id));
    expect(rows.length).toBeGreaterThanOrEqual(2);
    // An archived truck's papers are not scanned.
    const sold = await newTruck();
    const gone = await ok(
      record(safety, { kind: "filing", type: "hvut_2290", truckId: sold.id, expiresOn: days(7) }),
      201,
    );
    await ok(send(owner, "PATCH", `/v1/trucks/${sold.id}`, { archived: true }));
    const later = new Date(now.getTime() + DAY_MS);
    await scanCompliance(t.db, t.config.notifications, later);
    while (await runner.runOnce()) {}
    expect(await t.db.select().from(notification).where(eq(notification.entityId, gone.id))).toEqual([]);
    expect(rows[0]?.payload).toMatchObject({
      itemLabel: "PHMSA hazmat registration",
      subject: "Company",
      daysLeft: 7,
      path: `/compliance/records/${rec.id}`,
    });
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/compliance/records");
  await expectPages(t.app, owner, "/v1/compliance/records?status=active");
});
