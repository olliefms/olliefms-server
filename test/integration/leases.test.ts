import { eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { notification, principal } from "../../src/db/schema/index.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { fanoutHandler } from "../../src/notifications/fanout.js";
import { scanCompliance } from "../../src/notifications/jobs.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Leases of the company's trucks to a carrier (docs/design/leases.md): the
// carrier is a customer, its papers count for the trucks leased to it, and the
// crew's permit book shows them with the lease.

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
const safeId = "01900000-0000-7000-8000-000000000000";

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

const DAY_MS = 86_400_000;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const days = (k: number) => ymd(new Date(Date.now() + k * DAY_MS));

const record = (h: H, body: Record<string, unknown>) => send(h, "POST", "/v1/compliance/records", body);

async function newTruck() {
  n += 1;
  return ok(send(owner, "POST", "/v1/trucks", { unitNumber: `LS-${n}` }), 201);
}
async function newDriver() {
  n += 1;
  return ok(send(owner, "POST", "/v1/drivers", { name: `Lease driver ${n}` }), 201);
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
  await createUser(t, { username: "ls-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "ls-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "ls-safety", password: PASSWORD, roles: ["safety"] });
  await createUser(t, { username: "ls-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "ls-owner")).headers;
  dispatcher = (await accessTokenFor(t, "ls-dispatcher")).headers;
  safety = (await accessTokenFor(t, "ls-safety")).headers;
  driverUser = (await accessTokenFor(t, "ls-driver")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Lease Shipper" }), 201)).id;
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

async function carrier(name: string, more: Record<string, unknown> = {}) {
  return ok(send(owner, "POST", "/v1/customers", { name, ...more }), 201);
}
const lease = (carrierId: string, body: Record<string, unknown> = {}, status = 201) =>
  ok(send(safety, "POST", "/v1/leases", { carrierId, startsOn: days(-30), ...body }), status);
async function upload(type: string) {
  const d = await PDFDocument.create();
  d.addPage();
  const form = new FormData();
  form.set("metadata", JSON.stringify({ type }));
  form.append("page", new Blob([(await d.save()) as Uint8Array<ArrayBuffer>]), `${type}.pdf`);
  return ok(t.app.request("/v1/documents", { method: "POST", headers: owner, body: form }), 201);
}
// A driver with an account, seated in a truck.
async function crew() {
  n += 1;
  const username = `ls-seated-${n}`;
  await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
  const [pr] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, username));
  const driver = await ok(
    send(owner, "POST", "/v1/drivers", { name: `Seated ${n}`, principalId: pr?.id }),
    201,
  );
  const truck = await newTruck();
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driver.id] }));
  return { headers: (await accessTokenFor(t, username)).headers, driver, truck };
}
const DETAILS = {
  legalName: "Big Road Inway, Inc.",
  scac: "bgrd",
  address: { line1: "100 Example Pkwy", city: "Jacksonville", state: "FL", postalCode: "32224" },
  phone: "555-0100",
};

describe("carrier details", () => {
  it("keeps them on the customer, changes only what is given and lists carriers", async () => {
    const c = await carrier("Details Carrier", {
      mcNumber: "MC-123456",
      dotNumber: "241572",
      carrier: DETAILS,
    });
    expect(c.carrier).toMatchObject({ legalName: "Big Road Inway, Inc.", scac: "BGRD", email: null });
    expect((c.carrier as Rec).address).toMatchObject({ line1: "100 Example Pkwy", state: "FL" });
    const patch = (body: unknown) => ok(send(owner, "PATCH", `/v1/customers/${c.id}`, body));
    const next = await patch({ carrier: { phone: "555-0199" } });
    expect(next.carrier).toMatchObject({ phone: "555-0199", scac: "BGRD" });
    const listed = async (carrier: boolean) =>
      ((await ok(send(owner, "GET", `/v1/customers?limit=200&carrier=${carrier}`))).items as Rec[]).map(
        (r) => r.id,
      );
    expect(await listed(true)).toContain(c.id);
    expect(await listed(true)).not.toContain(customerId);
    expect(await listed(false)).toContain(customerId);
    expect((await patch({ carrier: null })).carrier).toBeNull();
    expect(await listed(true)).not.toContain(c.id);
    // A lease alone makes one a carrier.
    await lease(c.id);
    expect(await listed(true)).toContain(c.id);
    await refused(
      send(owner, "PATCH", `/v1/customers/${c.id}`, { carrier: { scac: "12" } }),
      400,
      "validation",
    );
  });
});

describe("leases", () => {
  it("records one with its trucks and papers, and shows it on the truck", async () => {
    const c = await carrier("Lease Carrier", { dotNumber: "7", carrier: DETAILS });
    const truck = await newTruck();
    const paper = await upload("lease_agreement");
    const made = await ok(
      send(owner, "POST", "/v1/leases", {
        carrierId: c.id,
        startsOn: days(-30),
        number: "BCO-9",
        endsOn: days(400),
        truckIds: [truck.id],
        documentIds: [paper.id],
      }),
      201,
    );
    expect(made).toMatchObject({
      number: "BCO-9",
      status: "active",
      agreementInCab: false,
      archived: false,
      documentIds: [paper.id],
      carrier: { id: c.id, name: "Lease Carrier", dotNumber: "7", scac: "BGRD", phone: "555-0100" },
      trucks: [{ truckId: truck.id, unitNumber: truck.unitNumber, addedOn: days(-30), removedOn: null }],
    });
    expect((await ok(send(owner, "GET", `/v1/trucks/${truck.id}`))).leasedTo).toEqual({
      leaseId: made.id,
      carrierId: c.id,
      carrierName: "Lease Carrier",
      endsOn: days(400),
    });
    const byCarrier = await ok(send(owner, "GET", `/v1/trucks?carrierId=${c.id}`));
    expect((byCarrier.items as Rec[]).map((r) => r.id)).toEqual([truck.id]);
    // The document says what it is linked to; the agreement is a money paper.
    expect((await ok(send(owner, "GET", `/v1/documents/${paper.id}`))).links).toEqual([
      { kind: "lease", id: made.id },
    ]);
    expect((await send(safety, "GET", `/v1/documents/${paper.id}`)).status).toBe(404);
    expect(await ok(send(safety, "GET", `/v1/leases/${made.id}`))).toEqual(made);
    expect((await send(driverUser, "GET", `/v1/leases/${made.id}`)).status).toBe(403);
    expect(
      (await send(dispatcher, "POST", "/v1/leases", { carrierId: c.id, startsOn: days(0) })).status,
    ).toBe(403);
    // It has history, so it is archived and not deleted.
    await refused(send(owner, "DELETE", `/v1/trucks/${truck.id}`), 409, "asset-in-use");
    const seen = (await ok(send(owner, "GET", `/v1/events?entityKind=lease&entityId=${made.id}`)))
      .items as Rec[];
    expect(seen.map((e) => e.type)).toEqual(["lease.created"]);
  });

  it("keeps a truck on one lease at a time", async () => {
    const a = await carrier("First Carrier");
    const b = await carrier("Second Carrier");
    const truck = await newTruck();
    const first = await lease(a.id, { truckIds: [truck.id] });
    const second = await lease(b.id);
    const add = (id: string, body: Record<string, unknown>) =>
      send(safety, "POST", `/v1/leases/${id}/trucks`, body);
    const clash = await refused(add(second.id, { truckIds: [truck.id] }), 409, "lease-state");
    expect(clash.detail).toMatch(new RegExp(`Truck ${truck.unitNumber} is on a lease to First Carrier`));
    await refused(add(first.id, { truckIds: [truck.id] }), 409, "lease-state");
    // Off the first from today, on the second from today.
    const entry = (first.trucks as Rec[])[0]?.id;
    const off = await ok(send(safety, "POST", `/v1/leases/${first.id}/trucks/${entry}/remove`, {}));
    expect(off.trucks).toMatchObject([{ removedOn: days(0) }]);
    await ok(add(second.id, { truckIds: [truck.id] }));
    expect((await ok(send(owner, "GET", `/v1/trucks/${truck.id}`))).leasedTo).toMatchObject({
      carrierId: b.id,
    });
    await refused(
      send(safety, "POST", `/v1/leases/${first.id}/trucks/${entry}/remove`, {}),
      409,
      "lease-state",
    );
    // Ending one frees its trucks from the day after; moving the end back takes them again, or is refused.
    const patch = (id: string, body: unknown) => send(safety, "PATCH", `/v1/leases/${id}`, body);
    expect(await ok(patch(second.id, { endsOn: days(10) }))).toMatchObject({ status: "ending" });
    const third = await lease(a.id, { startsOn: days(11), truckIds: [truck.id] });
    expect(third.status).toBe("upcoming");
    await refused(patch(second.id, { endsOn: null }), 409, "lease-state");
    expect(await ok(patch(third.id, { archived: true }))).toMatchObject({
      status: "archived",
      archived: true,
    });
    await refused(add(third.id, { truckIds: [truck.id] }), 409, "lease-state");
    await ok(patch(second.id, { endsOn: null }));
    await refused(patch(third.id, { archived: false }), 409, "lease-state");
    // On the day it went on, taking it off leaves no entry.
    const now = await ok(send(safety, "GET", `/v1/leases/${second.id}`));
    const last = (now.trucks as Rec[])[0]?.id;
    expect(
      (await ok(send(safety, "POST", `/v1/leases/${second.id}/trucks/${last}/remove`, {}))).trucks,
    ).toEqual([]);
  });

  it("refuses what cannot be", async () => {
    const c = await carrier("Strict Carrier");
    const post = (body: Record<string, unknown>) =>
      send(safety, "POST", "/v1/leases", { startsOn: days(0), ...body });
    await refused(post({ carrierId: "nope" }), 400, "validation");
    await refused(post({ carrierId: safeId }), 422, "link-unavailable");
    await refused(post({ carrierId: c.id, endsOn: days(-1) }), 400, "validation");
    await refused(post({ carrierId: c.id, truckIds: [safeId] }), 422, "link-unavailable");
    await refused(post({ carrierId: c.id, documentIds: [safeId] }), 422, "link-unavailable");
    // One the caller may not read may not be linked either.
    const secret = await upload("lease_agreement");
    await refused(post({ carrierId: c.id, documentIds: [secret.id] }), 422, "link-unavailable");
    const made = await lease(c.id, { startsOn: days(-5), endsOn: days(-1) });
    expect(made.status).toBe("ended");
    const truck = await newTruck();
    await refused(
      send(safety, "POST", `/v1/leases/${made.id}/trucks`, { truckIds: [truck.id] }),
      409,
      "lease-state",
    );
    await refused(send(safety, "PATCH", `/v1/leases/${made.id}`, { carrierId: c.id }), 400, "validation");
    expect((await send(safety, "GET", `/v1/leases/${safeId}`)).status).toBe(404);
  });
});

describe("papers a carrier holds", () => {
  it("counts them for its trucks alone, in the list and at dispatch", async () => {
    const c = await carrier("Paper Carrier");
    const leased = await newTruck();
    const own = await newTruck();
    const made = await lease(c.id, { truckIds: [leased.id] });
    await refused(
      record(safety, { kind: "filing", type: "irp_cab_card", carrierId: c.id, expiresOn: days(90) }),
      400,
      "validation",
    );
    const ifta = await ok(
      record(safety, { kind: "filing", type: "ifta_license", carrierId: c.id, expiresOn: days(-1) }),
      201,
    );
    expect(ifta.holder).toEqual({ kind: "carrier", id: c.id, label: "Paper Carrier" });
    // The company's own fuel tax return is not filed under it.
    await refused(
      send(owner, "PUT", "/v1/ifta/profile", { baseJurisdiction: "TN", licenseRecordId: ifta.id }),
      422,
      "link-unavailable",
    );
    const listed = async (q: string) =>
      ((await ok(send(safety, "GET", `/v1/compliance/records?limit=200&${q}`))).items as Rec[]).map(
        (r) => r.id,
      );
    expect(await listed(`carrierId=${c.id}`)).toEqual([ifta.id]);
    expect(await listed(`forTruckId=${leased.id}`)).toContain(ifta.id);
    expect(await listed(`forTruckId=${own.id}`)).not.toContain(ifta.id);
    expect(await listed("company=true")).not.toContain(ifta.id);

    const planned = await trip(leased.id, (await newDriver()).id);
    const other = await trip(own.id, (await newDriver()).id);
    const problem = await refused(dispatch(planned.id), 409, "compliance-expired");
    expect(problem.expired).toMatchObject([{ subject: "Paper Carrier", expiresOn: days(-1) }]);
    await ok(dispatch(other.id));
    // The company's own licence doesn't stand in for the carrier's.
    const ours = await ok(
      record(safety, { kind: "filing", type: "ifta_license", expiresOn: days(300) }),
      201,
    );
    await refused(dispatch(planned.id), 409, "compliance-expired");
    const renewed = await ok(
      send(safety, "POST", `/v1/compliance/records/${ifta.id}/renew`, { expiresOn: days(365) }),
      201,
    );
    expect(renewed.holder).toMatchObject({ kind: "carrier", id: c.id });
    // The carrier's Kentucky account counts for the truck's.
    const before = (await ok(dispatch(planned.id))).warnings as string[];
    expect(before.join(" ")).toMatch(/Kentucky KYU/);
    await undispatch(planned.id);
    await ok(record(safety, { kind: "permit", type: "kyu", carrierId: c.id, number: "K-1" }), 201);
    // The lease ends before the trip does.
    await ok(send(safety, "PATCH", `/v1/leases/${made.id}`, { endsOn: days(3) }));
    const early = (((await ok(dispatch(planned.id))).warnings ?? []) as string[]).join(" ");
    expect(early).toMatch(/its lease to Paper Carrier ends on/);
    await undispatch(planned.id);
    await ok(send(safety, "PATCH", `/v1/leases/${made.id}`, { endsOn: days(300) }));
    const after = (((await ok(dispatch(planned.id))).warnings ?? []) as string[]).join(" ");
    expect(after).not.toMatch(/Kentucky KYU|its lease/);
    await undispatch(planned.id);

    // Ours running out refuses the company's own truck and not the leased one.
    await undispatch(other.id);
    await ok(send(safety, "PATCH", `/v1/compliance/records/${ours.id}`, { expiresOn: days(-1) }));
    await refused(dispatch(other.id), 409, "compliance-expired");
    await ok(dispatch(planned.id));
    await ok(send(safety, "PATCH", `/v1/compliance/records/${ours.id}`, { archived: true }));
  });

  it("counts a carrier's insurance for a customer's requirements", async () => {
    const c = await carrier("Insured Carrier");
    const truck = await newTruck();
    await lease(c.id, { truckIds: [truck.id] });
    await ok(
      record(safety, {
        kind: "insurance",
        type: "motor_truck_cargo",
        carrierId: c.id,
        expiresOn: days(200),
        coverages: [{ type: "motor_truck_cargo", limit: 500_000 }],
      }),
      201,
    );
    const shipper = await carrier("Asking Shipper");
    await ok(
      send(owner, "PUT", `/v1/customers/${shipper.id}/insurance-requirements`, {
        items: [{ type: "motor_truck_cargo", minLimit: 250_000, additionalInsured: false }],
      }),
    );
    const check = (q = "") => ok(send(safety, "GET", `/v1/customers/${shipper.id}/insurance-check${q}`));
    expect((await check()).met).toBe(false);
    expect((await check(`?truckId=${truck.id}`)).met).toBe(true);
  });
});

describe("the permit book of a leased truck", () => {
  it("shows the lease and the carrier's papers, once each", async () => {
    const c = await carrier("Book Carrier", { mcNumber: "55", dotNumber: "66", carrier: DETAILS });
    const me = await crew();
    const other = await crew();
    const book = (h: H) => ok(send(h, "GET", "/v1/me/permit-book"));
    expect((await book(me.headers)).lease).toBeNull();
    const agreement = await upload("lease_agreement");
    const made = await ok(
      send(owner, "POST", "/v1/leases", {
        carrierId: c.id,
        startsOn: days(-3),
        truckIds: [me.truck.id],
        documentIds: [agreement.id],
      }),
      201,
    );
    const theirs = await ok(
      record(safety, { kind: "filing", type: "ifta_license", carrierId: c.id, number: "THEIRS" }),
      201,
    );
    const ours = await ok(record(safety, { kind: "filing", type: "ifta_license", number: "OURS" }), 201);
    const ids = (b: Rec) => (b.items as Rec[]).map((i) => i.id);
    const mine = await book(me.headers);
    expect(ids(mine)).toContain(theirs.id);
    expect(ids(mine)).not.toContain(ours.id);
    expect(ids(await book(other.headers))).toContain(ours.id);
    expect(ids(await book(other.headers))).not.toContain(theirs.id);
    // What the agreement pays stays out of the cab until the office says so.
    expect(mine.lease).toMatchObject({
      id: made.id,
      carrier: { name: "Book Carrier", dotNumber: "66" },
      documents: [],
    });
    const missing = mine.missing as Rec[];
    expect(missing).toContainEqual(expect.objectContaining({ kind: "lease", type: "lease_statement" }));
    expect(missing).toContainEqual(
      expect.objectContaining({
        type: "auto_liability",
        holder: { kind: "carrier", id: c.id, label: "Book Carrier" },
      }),
    );
    const page = (h: H, id: string) => send(h, "GET", `/v1/me/permit-book/documents/${id}/pages/1`);
    expect((await page(me.headers, agreement.id)).status).toBe(404);
    const statement = await upload("lease_statement");
    await ok(send(owner, "PATCH", `/v1/leases/${made.id}`, { documentIds: [agreement.id, statement.id] }));
    const stated = await book(me.headers);
    expect((stated.lease as Rec).documents).toEqual([
      { id: statement.id, type: "lease_statement", pages: 1 },
    ]);
    expect((stated.missing as Rec[]).map((m) => m.kind)).not.toContain("lease");
    expect((await page(me.headers, statement.id)).status).toBe(200);
    expect((await page(other.headers, statement.id)).status).toBe(404);
    const pdf = await send(me.headers, "GET", "/v1/me/permit-book/pdf");
    expect(pdf.status).toBe(200);
    // The cover and the statement's page.
    expect((await PDFDocument.load(await pdf.arrayBuffer())).getPageCount()).toBe(2);
    await ok(send(owner, "PATCH", `/v1/leases/${made.id}`, { agreementInCab: true }));
    expect(
      ((await book(me.headers)).lease as { documents: Rec[] }).documents.map((d) => d.id).sort(),
    ).toEqual([agreement.id, statement.id].sort());
    expect((await page(me.headers, agreement.id)).status).toBe(200);
    // Off the lease, the book is the company's again.
    await ok(send(owner, "PATCH", `/v1/leases/${made.id}`, { archived: true }));
    const back = await book(me.headers);
    expect(back.lease).toBeNull();
    expect(ids(back)).toContain(ours.id);
    expect(ids(back)).not.toContain(theirs.id);
  });
});

// Each of these was found by a review of the first version.
describe("leases, the harder cases", () => {
  const patch = (id: string, body: unknown, h = safety) => send(h, "PATCH", `/v1/leases/${id}`, body);
  const leasedTo = async (truck: Rec) =>
    (await ok(send(owner, "GET", `/v1/trucks/${truck.id}`))).leasedTo as Rec | null;

  it("moves the trucks that were on it from the start along with the start", async () => {
    const c = await carrier("Moving Carrier");
    const [a, b] = [await newTruck(), await newTruck()];
    const made = await lease(c.id, { startsOn: days(5), truckIds: [a.id] });
    await ok(send(safety, "POST", `/v1/leases/${made.id}/trucks`, { truckIds: [b.id], addedOn: days(8) }));
    const moved = await ok(patch(made.id, { startsOn: days(-1) }));
    expect((moved.trucks as Rec[]).map((x) => x.addedOn)).toEqual([days(-1), days(8)]);
    expect(await leasedTo(a)).toMatchObject({ carrierId: c.id });
    expect(await leasedTo(b)).toBeNull();
  });

  it("changes the day a truck comes off, unless it is on another lease by then", async () => {
    const c = await carrier("Leaving Carrier");
    const next = await carrier("Next Carrier");
    const truck = await newTruck();
    const made = await lease(c.id, { truckIds: [truck.id] });
    const entry = (made.trucks as Rec[])[0]?.id;
    const off = (body: unknown) => send(safety, "POST", `/v1/leases/${made.id}/trucks/${entry}/remove`, body);
    await ok(off({ removedOn: days(30) }));
    expect((await ok(off({ removedOn: days(3) }))).trucks).toMatchObject([{ removedOn: days(3) }]);
    await lease(next.id, { startsOn: days(3), truckIds: [truck.id] });
    await refused(off({ removedOn: days(4) }), 409, "lease-state");
    expect((await ok(off({}))).trucks).toMatchObject([{ removedOn: days(0) }]);
    await refused(off({}), 409, "lease-state");
  });

  it("lets only who sees rates show the agreement to a crew", async () => {
    const c = await carrier("Private Carrier");
    const made = await lease(c.id);
    expect((await patch(made.id, { agreementInCab: true })).status).toBe(403);
    await ok(patch(made.id, { agreementInCab: true }, owner));
    // One already shown doesn't stop other changes, or turning it off.
    await ok(patch(made.id, { agreementInCab: true, notes: "x" }));
    await ok(patch(made.id, { agreementInCab: false }));
    const body = { carrierId: c.id, startsOn: days(0), agreementInCab: true };
    expect((await send(safety, "POST", "/v1/leases", body)).status).toBe(403);
  });

  it("keeps a carrier unarchived while a lease to it runs", async () => {
    const c = await carrier("Kept Carrier");
    const made = await lease(c.id);
    const archive = () => send(owner, "PATCH", `/v1/customers/${c.id}`, { archived: true });
    await refused(archive(), 409, "lease-state");
    await ok(patch(made.id, { endsOn: days(-1) }));
    await ok(archive());
  });

  it("warns at dispatch by the carrier the trip starts under", async () => {
    const c = await carrier("Coming Carrier");
    const truck = await newTruck();
    await lease(c.id, { startsOn: days(5), truckIds: [truck.id] });
    await ok(record(safety, { kind: "filing", type: "ucr", carrierId: c.id, expiresOn: days(-20) }), 201);
    const planned = await trip(truck.id, (await newDriver()).id);
    const said = ((await ok(dispatch(planned.id))).warnings as string[]).join(" ");
    expect(said).toMatch(/Coming Carrier: UCR registration ran out/);
    await undispatch(planned.id);
  });

  it("warns of a truck off its lease with no liability cover of the company's own", async () => {
    const c = await carrier("Former Carrier");
    const truck = await newTruck();
    const made = await lease(c.id, { truckIds: [truck.id] });
    const planned = await trip(truck.id, (await newDriver()).id);
    const said = async (id = planned.id) => {
      const warnings = ((await ok(dispatch(id))).warnings ?? []) as string[];
      await undispatch(id);
      return warnings.filter((w) => /its lease to/.test(w));
    };
    expect(await said()).toEqual([]);
    await ok(patch(made.id, { endsOn: days(-1) }));
    const warning = `Truck ${truck.unitNumber}: its lease to Former Carrier ended on ${days(-1)}, and no auto liability policy of your own is in force`;
    expect(await said()).toEqual([warning]);
    // One never leased to anyone is dispatched without a word.
    expect(await said((await trip((await newTruck()).id, (await newDriver()).id)).id)).toEqual([]);

    const cover = (more: Record<string, unknown>) =>
      ok(record(safety, { kind: "insurance", type: "auto_liability", coverages: [], ...more }), 201);
    // The carrier's own policy is no cover any more, and one yet to start is none yet.
    await cover({ carrierId: c.id });
    const later = await cover({ truckId: truck.id, validFrom: days(60) });
    expect(await said()).toEqual([warning]);
    await ok(send(safety, "PATCH", `/v1/compliance/records/${later.id}`, { validFrom: days(-1) }));
    expect(await said()).toEqual([]);
    await ok(send(safety, "PATCH", `/v1/compliance/records/${later.id}`, { archived: true }));
    expect(await said()).toEqual([warning]);
    // Cover as a line of another policy is cover too.
    const package_ = await cover({
      type: "general_liability",
      coverages: [{ type: "auto_liability", limit: 1_000_000 }],
    });
    expect(await said()).toEqual([]);
    await ok(send(safety, "PATCH", `/v1/compliance/records/${package_.id}`, { archived: true }));
    // Back on a lease, or the old one a mistake.
    const back = await lease(c.id, { startsOn: days(0), truckIds: [truck.id] });
    expect(await said()).toEqual([]);
    await ok(patch(back.id, { archived: true }));
    await ok(patch(made.id, { archived: true }));
    expect(await said()).toEqual([]);
  });

  it("goes by the last day the truck itself was on a lease", async () => {
    const c = await carrier("Long Haul Carrier");
    const first = await carrier("Earlier Carrier");
    const truck = await newTruck();
    await lease(first.id, { startsOn: days(-90), endsOn: days(-40), truckIds: [truck.id] });
    const made = await lease(c.id, { truckIds: [truck.id] });
    const planned = await trip(truck.id, (await newDriver()).id);
    const said = async () => {
      const warnings = ((await ok(dispatch(planned.id))).warnings ?? []) as string[];
      await undispatch(planned.id);
      return warnings.filter((w) => /its lease to/.test(w));
    };
    // Over between today and the trip: said once, by its end.
    await ok(patch(made.id, { endsOn: days(0) }));
    expect(await said()).toEqual([expect.stringMatching(/its lease to Long Haul Carrier ends on/)]);
    await ok(patch(made.id, { endsOn: null }));
    // Taken off a lease that runs on for others, and put on one for no day at all since.
    const entry = (made.trucks as Rec[])[0]?.id;
    const off = (id: string, e: unknown, removedOn: string) =>
      ok(send(safety, "POST", `/v1/leases/${id}/trucks/${e}/remove`, { removedOn }));
    await off(made.id, entry, days(-5));
    const none = await lease(first.id, { startsOn: days(-3), truckIds: [truck.id] });
    await off(none.id, (none.trucks as Rec[])[0]?.id, days(-3));
    expect(await said()).toEqual([
      expect.stringContaining(`its lease to Long Haul Carrier ended on ${days(-6)},`),
    ]);
  });

  it("does not email certificates in our name for a carrier's policy", async () => {
    const c = await carrier("Certified Carrier");
    const policy = await ok(
      record(safety, { kind: "insurance", type: "general_liability", carrierId: c.id, coverages: [] }),
      201,
    );
    await refused(
      send(safety, "POST", `/v1/compliance/records/${policy.id}/certificates/send`, {
        to: ["a@example.com"],
      }),
      409,
      "compliance-state",
    );
  });

  it("hides a company permit from the book only for one of the carrier's as good", async () => {
    const c = await carrier("Permit Carrier");
    const me = await crew();
    await lease(c.id, { truckIds: [me.truck.id] });
    const authority = async (states: string[], more: Record<string, unknown> = {}) =>
      (
        await ok(
          record(safety, {
            kind: "permit",
            type: "intrastate_authority",
            jurisdictions: states,
            carryInCab: true,
            ...more,
          }),
          201,
        )
      ).id;
    const theirs = await authority(["TX", "OK"], { carrierId: c.id });
    const ca = await authority(["CA"], { number: "1" });
    const tx = await authority(["TX"], { number: "2" });
    // The carrier's fuel tax licence ran out; ours is no answer to that.
    await ok(
      record(safety, { kind: "filing", type: "ifta_license", carrierId: c.id, expiresOn: days(-3) }),
      201,
    );
    const ours = await ok(record(safety, { kind: "filing", type: "ifta_license", number: "OWN" }), 201);
    const book = await ok(send(me.headers, "GET", "/v1/me/permit-book"));
    const ids = (book.items as Rec[]).map((i) => i.id);
    expect(ids).toContain(theirs);
    expect(ids).toContain(ca);
    expect(ids).not.toContain(tx);
    expect(book.missing).toContainEqual(
      expect.objectContaining({ type: "ifta_license", holder: expect.objectContaining({ id: c.id }) }),
    );
    for (const id of [ours.id, ca, tx]) {
      await ok(send(safety, "PATCH", `/v1/compliance/records/${id}`, { archived: true }));
    }
  });
});

describe("a caller who may write and not read", () => {
  it("is answered with what it wrote, and reads nothing", async () => {
    const c = await carrier("Write-only Carrier");
    const h = (await accessTokenFor(t, "ls-owner", [SCOPE.complianceWrite])).headers;
    const made = await ok(send(h, "POST", "/v1/leases", { carrierId: c.id, startsOn: days(0) }), 201);
    expect(made).toMatchObject({ status: "active", carrier: { id: c.id } });
    expect(await ok(send(h, "PATCH", `/v1/leases/${made.id}`, { number: "9" }))).toMatchObject({
      number: "9",
    });
    const paper = await ok(record(h, { kind: "permit", type: "kyu", carrierId: c.id }), 201);
    expect(paper).toMatchObject({ type: "kyu", holder: { kind: "carrier", id: c.id } });
    for (const path of [`/v1/leases/${made.id}`, `/v1/compliance/records/${paper.id}`]) {
      expect((await send(h, "GET", path)).status).toBe(403);
    }
  });
});

describe("reminders", () => {
  it("tells of a lease about to end, and of a carrier's paper only while trucks are leased to it", async () => {
    const c = await carrier("Ending Carrier");
    const idle = await carrier("Idle Carrier");
    const truck = await newTruck();
    const made = await lease(c.id, { endsOn: days(7), truckIds: [truck.id] });
    const empty = await lease(c.id, { startsOn: days(-2), endsOn: days(7) });
    // Renewed: a lease to the same carrier follows the next day.
    const kept = await newTruck();
    const renewed = await lease(c.id, { endsOn: days(7), truckIds: [kept.id] });
    await lease(c.id, { startsOn: days(8), truckIds: [kept.id] });
    const paper = (carrierId: string) =>
      ok(record(safety, { kind: "filing", type: "hazmat_registration", carrierId, expiresOn: days(7) }), 201);
    const counts = await paper(c.id);
    const not = await paper(idle.id);
    await ok(send(safety, "GET", "/v1/notifications"));
    await scanCompliance(t.db, t.config.notifications, new Date(`${days(0)}T18:00:00Z`));
    while (await runner.runOnce()) {}
    const told = async (id: string) =>
      await t.db.select().from(notification).where(eq(notification.entityId, id));
    expect((await told(made.id))[0]?.payload).toMatchObject({
      itemLabel: "Lease",
      subject: "Ending Carrier",
      daysLeft: 7,
      path: `/compliance/leases/${made.id}`,
    });
    expect((await told(counts.id)).length).toBeGreaterThan(0);
    expect(await told(not.id)).toEqual([]);
    expect(await told(empty.id)).toEqual([]);
    expect(await told(renewed.id)).toEqual([]);
  });
});

// After everything above, on the leases it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/leases");
  await expectPages(t.app, owner, "/v1/leases?archived=any");
  await expectPages(t.app, owner, "/v1/leases?status=active");
  await expectPages(t.app, owner, "/v1/customers?carrier=true");
});
