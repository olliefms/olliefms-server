import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailMessage } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Insurance depth (decisions PI16-PI19): policy schedules, owner-operator
// cover, cargo value and hazmat, customer requirements, and certificates by
// email. All of it warns at dispatch; none of it refuses.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;
let safety: H;
let customerId: string;
let pickup: string;
let delivery: string;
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
async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

const PDF = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");
const DAY_MS = 86_400_000;
const days = (k: number) => new Date(Date.now() + k * DAY_MS).toISOString().slice(0, 10);
const record = (body: Record<string, unknown>) =>
  ok(send(safety, "POST", "/v1/compliance/records", body), 201);

async function newTruck(extra: Record<string, unknown> = {}) {
  n += 1;
  return ok(send(owner, "POST", "/v1/trucks", { unitNumber: `ID-${n}`, ...extra }), 201);
}
async function newDriver(extra: Record<string, unknown> = {}) {
  n += 1;
  return ok(send(owner, "POST", "/v1/drivers", { name: `Insured driver ${n}`, ...extra }), 201);
}
async function trip(
  truckId: string,
  driverId: string,
  load: Record<string, unknown> = {},
  cust = customerId,
) {
  const l = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId: cust,
      stops: [
        { type: "pickup", facilityId: pickup, appointmentStart: `${days(5)}T08:00` },
        { type: "delivery", facilityId: delivery, appointmentStart: `${days(5)}T16:00` },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
      ...load,
    }),
    201,
  );
  const tr = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId,
      driverId,
      stops: (l.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  return { load: l, trip: tr };
}
async function warningsOf(tripId: string) {
  const d = await ok(send(dispatcher, "PUT", `/v1/trips/${tripId}/dispatch`));
  await ok(send(dispatcher, "DELETE", `/v1/trips/${tripId}/dispatch`));
  return ((d.warnings as string[] | undefined) ?? []).join("\n");
}

beforeAll(async () => {
  t = await testApp({ EMAIL_PROVIDER: "log", EMAIL_FROM: "office@olliefms.example" });
  await createUser(t, { username: "id-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "id-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "id-safety", password: PASSWORD, roles: ["safety"] });
  owner = (await accessTokenFor(t, "id-owner")).headers;
  dispatcher = (await accessTokenFor(t, "id-dispatcher")).headers;
  safety = (await accessTokenFor(t, "id-safety")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Insured Shipper" }), 201)).id;
  const place = async (name: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "Nashville", state: "TN" },
          lat: 36,
          lng: -86,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  pickup = await place("Insured pickup");
  delivery = await place("Insured delivery");
});
afterAll(async () => {
  await t?.stop();
});

describe("loads", () => {
  it("keeps cargo value and hazmat", async () => {
    const truck = await newTruck();
    const driver = await newDriver();
    const { load } = await trip(truck.id, driver.id, { cargoValue: 125000.5, hazmat: true });
    expect(load).toMatchObject({ cargoValue: 125000.5, hazmat: true });
    const patched = await ok(
      send(owner, "PATCH", `/v1/loads/${load.id}`, { cargoValue: null, hazmat: false }),
    );
    expect(patched).toMatchObject({ cargoValue: null, hazmat: false });
  });
});

describe("insurance at dispatch", () => {
  it("schedules units and drivers, and warns of one not listed", async () => {
    await refused(
      send(safety, "POST", "/v1/compliance/records", { kind: "filing", type: "ucr", schedulesUnits: true }),
      400,
      "validation",
    );
    const policy = await record({
      kind: "insurance",
      type: "auto_liability",
      number: "AL-SCHED",
      expiresOn: days(200),
      schedulesUnits: true,
      schedulesDrivers: true,
      coverages: [{ type: "auto_liability", limit: 1_000_000 }],
    });
    expect(policy.insurance).toMatchObject({ schedulesUnits: true, schedulesDrivers: true });
    const listedTruck = await newTruck();
    const otherTruck = await newTruck();
    const listedDriver = await newDriver();
    const otherDriver = await newDriver();
    const path = `/v1/compliance/records/${policy.id}/schedule`;
    const entry = await ok(send(safety, "POST", path, { truckId: listedTruck.id, statedValue: 90000 }), 201);
    expect(entry).toMatchObject({ holder: { kind: "truck", id: listedTruck.id }, statedValue: 90000 });
    await refused(send(safety, "POST", path, { truckId: listedTruck.id }), 409, "compliance-state");
    await refused(
      send(safety, "POST", path, { driverId: listedDriver.id, statedValue: 1 }),
      400,
      "validation",
    );
    await ok(send(safety, "POST", path, { driverId: listedDriver.id }), 201);
    // Only a company policy keeps a schedule.
    await refused(
      send(safety, "POST", "/v1/compliance/records", {
        kind: "insurance",
        type: "bobtail",
        truckId: otherTruck.id,
        schedulesUnits: true,
      }),
      400,
      "validation",
    );
    expect(((await ok(send(dispatcher, "GET", path))).items as Rec[]).length).toBe(2);

    const good = await trip(listedTruck.id, listedDriver.id);
    expect(await warningsOf(good.trip.id)).not.toMatch(/schedule/);
    const bad = await trip(otherTruck.id, otherDriver.id);
    const said = await warningsOf(bad.trip.id);
    expect(said).toMatch(new RegExp(`Truck ${otherTruck.unitNumber} is not on the schedule of .*AL-SCHED`));
    expect(said).toMatch(new RegExp(`${otherDriver.name} is not on the schedule`));
    // No dollar amounts of the fleet's own policies in a warning.
    expect(said).not.toMatch(/1,000,000/);

    // Taken off the schedule today, the truck warns again.
    await ok(send(safety, "POST", `${path}/${entry.id}/remove`, {}));
    // Removed the day it was added: the entry is gone, never in force.
    expect(((await ok(send(dispatcher, "GET", path))).items as Rec[]).length).toBe(1);
    expect(await warningsOf(good.trip.id)).toMatch(new RegExp(`Truck ${listedTruck.unitNumber} is not on`));
    const back = await ok(send(safety, "POST", path, { truckId: listedTruck.id, addedOn: days(-30) }), 201);
    expect(back.addedOn).toBe(days(-30));
    // The driver comes off in 400 days; listed until then, not again before.
    const items = (await ok(send(dispatcher, "GET", path))).items as Rec[];
    const driverEntry = items.find((e) => (e.holder as Rec).id === listedDriver.id) as Rec;
    await ok(send(safety, "POST", `${path}/${driverEntry.id}/remove`, { removedOn: days(400) }));
    await refused(send(safety, "POST", path, { driverId: listedDriver.id }), 409, "compliance-state");

    // A renewal lists what the old term listed at its end.
    const renewed = await ok(
      send(safety, "POST", `/v1/compliance/records/${policy.id}/renew`, { expiresOn: days(565) }),
      201,
    );
    const carried = (await ok(send(dispatcher, "GET", `/v1/compliance/records/${renewed.id}/schedule`)))
      .items as Rec[];
    expect(carried.map((e) => (e.holder as Rec).id).sort()).toEqual([listedTruck.id, listedDriver.id].sort());
    expect(carried.every((e) => e.addedOn === days(201))).toBe(true);
    expect(carried.find((e) => (e.holder as Rec).id === listedDriver.id)?.removedOn).toBe(days(400));

    // Done with schedules: later tests use other units.
    await ok(send(safety, "PATCH", `/v1/compliance/records/${renewed.id}`, { archived: true }));
    await ok(send(safety, "PATCH", `/v1/compliance/records/${policy.id}`, { archived: true }));
  });

  it("warns when cargo is worth more than the cargo cover, and of hazmat without registration or endorsement", async () => {
    await record({
      kind: "insurance",
      type: "motor_truck_cargo",
      number: "CARGO-1",
      expiresOn: days(100),
      coverages: [{ type: "motor_truck_cargo", limit: 100_000 }],
    });
    const truck = await newTruck();
    const driver = await newDriver();
    const { trip: rich } = await trip(truck.id, driver.id, { cargoValue: 250_000 });
    expect(await warningsOf(rich.id)).toMatch(/is worth \$250,000, more than the cargo cover in force/);
    const { trip: modest } = await trip(truck.id, driver.id, { cargoValue: 80_000 });
    expect(await warningsOf(modest.id)).not.toMatch(/cargo cover/);

    const { trip: hz, load } = await trip(truck.id, driver.id, { hazmat: true });
    let said = await warningsOf(hz.id);
    expect(said).toMatch(
      new RegExp(`${driver.name} has no hazmat \\(H or X\\) endorsement for hazmat load ${load.loadNumber}`),
    );
    expect(said).toMatch(/no PHMSA hazmat registration in force/);
    await ok(send(owner, "PATCH", `/v1/drivers/${driver.id}`, { cdlClass: "A", cdlEndorsements: ["X"] }));
    await record({ kind: "filing", type: "hazmat_registration", expiresOn: days(300) });
    said = await warningsOf(hz.id);
    expect(said).not.toMatch(/hazmat/i);
  });

  it("warns of an owner-operator without their own cover", async () => {
    const truck = await newTruck({ ownership: "owner_operator", ownerName: "Pat Owner" });
    const driver = await newDriver({ classification: "owner_operator" });
    const { trip: tr } = await trip(truck.id, driver.id);
    const said = await warningsOf(tr.id);
    expect(said).toMatch(new RegExp(`${driver.name}: no occupational accident`));
    expect(said).toMatch(new RegExp(`Truck ${truck.unitNumber}: no non-trucking liability or bobtail`));
    await record({
      kind: "insurance",
      type: "occupational_accident",
      driverId: driver.id,
      expiresOn: days(100),
    });
    await record({ kind: "insurance", type: "bobtail", truckId: truck.id, expiresOn: days(100) });
    const after = await warningsOf(tr.id);
    expect(after).not.toMatch(/occupational accident|non-trucking/);
  });

  it("checks a customer's insurance requirements, at dispatch and on request", async () => {
    const strict = (await ok(send(owner, "POST", "/v1/customers", { name: "Strict Broker" }), 201)).id;
    const req = `/v1/customers/${strict}/insurance-requirements`;
    await refused(
      send(owner, "PUT", req, {
        items: [
          { type: "general_liability", minLimit: null, additionalInsured: false },
          { type: "general_liability", minLimit: 1, additionalInsured: false },
        ],
      }),
      400,
      "validation",
    );
    await ok(
      send(owner, "PUT", req, {
        items: [
          { type: "motor_truck_cargo", minLimit: 250_000, additionalInsured: false },
          { type: "general_liability", minLimit: null, additionalInsured: true },
          { type: "reefer_breakdown", minLimit: null, additionalInsured: false },
        ],
      }),
    );
    expect(((await ok(send(dispatcher, "GET", req))).items as Rec[]).map((i) => i.type)).toEqual([
      "motor_truck_cargo",
      "general_liability",
      "reefer_breakdown",
    ]);
    const check = await ok(send(safety, "GET", `/v1/customers/${strict}/insurance-check`));
    expect(check.met).toBe(false);
    expect((check.items as Rec[])[0]).toMatchObject({
      type: "motor_truck_cargo",
      met: false,
      cover: { label: expect.any(String), limit: 100_000 },
    });

    const truck = await newTruck();
    const driver = await newDriver();
    const { trip: dry } = await trip(truck.id, driver.id, {}, strict);
    const said = await warningsOf(dry.id);
    expect(said).toMatch(/Strict Broker asks for motor truck cargo of at least \$250,000/);
    expect(said).toMatch(/Strict Broker asks for general liability: none in force/);
    // Reefer breakdown is asked of reefer loads only.
    expect(said).not.toMatch(/reefer/);
    const { trip: cold } = await trip(truck.id, driver.id, { equipmentType: "reefer" }, strict);
    expect(await warningsOf(cold.id)).toMatch(/reefer breakdown: none in force/);
  });
});

describe("certificates", () => {
  it("emails the certificate to a customer and asks the agent for a new one", async () => {
    const policy = await record({
      kind: "insurance",
      type: "general_liability",
      number: "GL-77",
      expiresOn: days(150),
    });
    const send_ = `/v1/compliance/records/${policy.id}/certificates/send`;
    await refused(send(safety, "POST", send_, { to: ["broker@example.com"] }), 422, "link-unavailable");

    const form = new FormData();
    form.set("metadata", JSON.stringify({ type: "certificate_of_insurance" }));
    form.append("page", new Blob([PDF as Uint8Array<ArrayBuffer>]), "coi.pdf");
    const doc = await ok(t.app.request("/v1/documents", { method: "POST", headers: owner, body: form }), 201);
    await ok(send(safety, "PATCH", `/v1/compliance/records/${policy.id}`, { documentIds: [doc.id] }));

    const sent = await ok(
      send(safety, "POST", send_, { to: ["Broker@Example.com", "ops@example.com"], customerId }),
      202,
    );
    expect(sent).toMatchObject({
      documentId: doc.id,
      to: ["broker@example.com", "ops@example.com"],
      customerId,
    });
    const mails = await t.db.select().from(emailMessage).where(eq(emailMessage.purpose, "certificate"));
    expect(mails.map((m) => m.toAddress).sort()).toEqual(["broker@example.com", "ops@example.com"]);
    expect(mails[0]?.attachments).toContainEqual(
      expect.objectContaining({ kind: "document", filename: "Certificate-of-insurance-GL-77.pdf" }),
    );
    // A policy no longer in force sends no certificate.
    const lapsed = await record({
      kind: "insurance",
      type: "umbrella",
      validFrom: days(-400),
      expiresOn: days(-35),
    });
    await refused(
      send(safety, "POST", `/v1/compliance/records/${lapsed.id}/certificates/send`, {
        to: ["b@example.com"],
      }),
      409,
      "compliance-state",
    );
    await refused(send(dispatcher, "POST", send_, { to: ["x@example.com"] }), 403, "insufficient_scope");

    const ask = `/v1/compliance/records/${policy.id}/certificates/request`;
    await refused(send(safety, "POST", ask, { customerId }), 409, "no-recipients");
    await ok(
      send(safety, "PATCH", `/v1/compliance/records/${policy.id}`, { agentEmail: "agent@insure.example" }),
    );
    await refused(send(safety, "POST", ask, {}), 422, "link-unavailable");
    const asked = await ok(send(safety, "POST", ask, { customerId, additionalInsured: true }), 202);
    expect(asked).toMatchObject({
      to: "agent@insure.example",
      holderName: "Insured Shipper",
      additionalInsured: true,
    });
    const [mail] = await t.db
      .select()
      .from(emailMessage)
      .where(eq(emailMessage.toAddress, "agent@insure.example"));
    expect(mail?.bodyText).toMatch(/Insured Shipper/);
    expect(mail?.bodyText).toMatch(/additional insured/);

    // A permit has no certificate.
    const permit = await record({ kind: "permit", type: "twic", driverId: (await newDriver()).id });
    await refused(
      send(safety, "POST", `/v1/compliance/records/${permit.id}/certificates/send`, {
        to: ["a@example.com"],
      }),
      409,
      "compliance-state",
    );
  });
});
