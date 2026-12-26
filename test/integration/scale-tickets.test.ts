import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events, principal, scaleTicket } from "../../src/db/schema/index.js";
import { documentsOfLoad } from "../../src/documents/evidence.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, switchTabletsOn, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const HOUR = 3_600_000;
const NOBODY = "019b0000-0000-7000-8000-000000000000";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Ticket = Rec & {
  weights: { verdict: string; advice: Record<string, unknown> | null; notChecked: string[] };
};

let t: TestApp;
let owner: H;
let dispatcher: H;
let safety: H;
let billing: H;
let danUser: H;
let eveUser: H;
let dan: Rec;
let eve: Rec;
let customerId: string;
let facilityId: string;
let n = 0;

beforeAll(async () => {
  t = await testApp();
  await switchTabletsOn(t.db);
  for (const [username, role] of [
    ["st-owner", "owner"],
    ["st-dispatcher", "dispatcher"],
    ["st-safety", "safety"],
    ["st-billing", "billing"],
    ["st-dan", "driver"],
    ["st-eve", "driver"],
  ] as const) {
    await createUser(t, { username, password: PASSWORD, roles: [role] });
  }
  owner = (await accessTokenFor(t, "st-owner")).headers;
  dispatcher = (await accessTokenFor(t, "st-dispatcher")).headers;
  safety = (await accessTokenFor(t, "st-safety")).headers;
  billing = (await accessTokenFor(t, "st-billing")).headers;
  await ok(
    send(owner, "POST", "/v1/terminals", { name: "Home", timezone: "America/Chicago", isDefault: true }),
    201,
  );
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Acme" }), 201)).id;
  facilityId = (
    await ok(
      send(owner, "POST", "/v1/facilities", {
        name: "Dallas DC",
        address: { line1: "1 Main St", city: "Dallas", state: "TX" },
        timezone: "America/Chicago",
      }),
      201,
    )
  ).id;
  const linked = async (name: string, username: string) => {
    const [who] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, username));
    return ok(send(owner, "POST", "/v1/drivers", { name, principalId: who?.id }), 201);
  };
  dan = await linked("Dan", "st-dan");
  eve = await linked("Eve", "st-eve");
  danUser = (await accessTokenFor(t, "st-dan")).headers;
  eveUser = (await accessTokenFor(t, "st-eve")).headers;
});
afterAll(async () => {
  await t?.stop();
});

function send(h: H, method: string, path: string, body?: unknown, extra: H = {}) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...extra, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function ok<T = Rec>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (r.status === 204 ? {} : await r.json()) as T;
}
async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

const newTruck = async (extra: object = {}) => {
  n += 1;
  return ok(send(owner, "POST", "/v1/trucks", { unitNumber: `ST-${n}`, ...extra }), 201);
};
const newTrailer = async () => {
  n += 1;
  return ok(send(owner, "POST", "/v1/trailers", { unitNumber: `STT-${n}`, type: "dry_van" }), 201);
};
const axles = (steer: number, drive: number, trailer: number) => [
  { kind: "steer", weightLbs: steer },
  { kind: "drive", weightLbs: drive },
  { kind: "trailer", weightLbs: trailer },
];
const enter = (h: H, body: Record<string, unknown>, extra: H = {}) =>
  send(h, "POST", "/v1/scale-tickets", body, extra);
const read = (h: H, id: string) => send(h, "GET", `/v1/scale-tickets/${id}`);
const patch = (h: H, id: string, body: unknown) => send(h, "PATCH", `/v1/scale-tickets/${id}`, body);
const list = async (h: H, query = "") =>
  (await ok<{ items: Ticket[] }>(send(h, "GET", `/v1/scale-tickets?limit=100${query}`))).items;

function upload(h: H, metadata: unknown) {
  const form = new FormData();
  form.append("metadata", JSON.stringify(metadata));
  form.append("page", new File([Buffer.from(`%PDF-1.4\n${Math.random()}`)], "ticket.pdf"));
  return t.app.request("/v1/documents", { method: "POST", headers: h, body: form });
}

// A dispatched trip of the driver's: a truck they sit in, a trailer, a load.
async function rig(driverId: string, weightLbs: number | null = 42_000) {
  const truck = await newTruck({ axles: 3 });
  const trailer = await newTrailer();
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driverId] }));
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      ...(weightLbs ? { weightLbs } : {}),
      stops: [
        { type: "pickup", facilityId, appointmentStart: ago(-2) },
        { type: "delivery", facilityId, appointmentStart: ago(-40) },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
  const trip = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId,
      trailerIds: [trailer.id],
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
  return { truck, trailer, load, trip };
}
const finish = (trip: Rec) =>
  ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/cancellation`, { reason: "no_driver_available" }));

describe("entering a scale ticket", () => {
  it("takes what is hooked, not a planned trailer still to be hooked", async () => {
    const { truck, trailer: planned, trip } = await rig(dan.id);
    const wrong = await newTrailer();
    const hook = (...trailers: Rec[]) =>
      ok(
        send(danUser, "PUT", "/v1/me/equipment/trailers", {
          trailers: trailers.map((x) => ({ trailerId: x.id })),
        }),
      );
    const bobtail = { axleGroups: axles(11_000, 9_000, 0).slice(0, 2) };
    const onTrip = async () =>
      ((await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`))).trailers as Rec[]).map((x) => x.id);
    // The hitches begin after the ticket's time: the trip's list stands.
    const weighedAt = new Date().toISOString();
    await hook(planned);
    expect((await ok(enter(danUser, { grossLbs: 30_000, weighedAt }), 201)).trailerIds).toEqual([planned.id]);
    // The trip waits for the second trailer; the first is what was weighed.
    const second = await newTrailer();
    await ok(send(dispatcher, "PATCH", `/v1/trips/${trip.id}`, { trailerIds: [planned.id, second.id] }));
    expect((await ok(enter(danUser, { grossLbs: 30_000 }), 201)).trailerIds).toEqual([planned.id]);
    // Dropped again, the truck alone is weighed.
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/trailers`, { trailerIds: [wrong.id] }));
    await hook();
    expect(await onTrip()).toEqual([planned.id, second.id]);
    expect((await ok(enter(danUser, bobtail), 201)).trailerIds).toEqual([]);
    await finish(trip);
  });

  it("fills in a driver's trip, truck and trailer and says what to move", async () => {
    const { truck, trailer, trip, load } = await rig(dan.id);
    const ticket = await ok<Ticket>(
      enter(danUser, {
        scaleCompany: "CAT Scale",
        scaleNumber: "1234",
        ticketNumber: "A-100",
        axleGroups: axles(11_800, 35_000, 32_000),
      }),
      201,
    );
    expect(ticket).toMatchObject({
      truckId: truck.id,
      trailerIds: [trailer.id],
      driverId: dan.id,
      tripId: trip.id,
      loaded: true,
      scaleKind: "public",
      grossLbs: 78_800,
      cargo: null,
      onBehalfOf: null,
      weights: {
        verdict: "over",
        notChecked: ["axle_count", "bridge"],
        advice: { action: "slide_tandems_forward", minLbs: 1000, maxLbs: 2000 },
      },
    });
    expect(ticket.axleGroups).toEqual([
      { kind: "steer", axles: 1, axlesFrom: "assumed", weightLbs: 11_800, spreadFeet: null, gapFeet: null },
      { kind: "drive", axles: 2, axlesFrom: "truck", weightLbs: 35_000, spreadFeet: null, gapFeet: null },
      { kind: "trailer", axles: 2, axlesFrom: "assumed", weightLbs: 32_000, spreadFeet: null, gapFeet: null },
    ]);
    // The driver is shown no permits, nor a load's weight.
    expect(ticket).not.toHaveProperty("overweightPermitIds");
    expect(ticket).not.toHaveProperty("declaredLbs");
    expect(await ok(read(dispatcher, ticket.id))).toMatchObject({
      overweightPermitIds: [],
      declaredLbs: 42_000,
    });
    // Safety reads tickets, not loads.
    expect(await ok(read(safety, ticket.id))).not.toHaveProperty("declaredLbs");
    expect((await list(dispatcher, `&loadId=${load.id}`)).map((i) => i.id)).toEqual([ticket.id]);
    expect((await list(dispatcher, `&trailerId=${trailer.id}`)).map((i) => i.id)).toEqual([ticket.id]);
    expect(await list(dispatcher, `&truckId=${truck.id}&loaded=false`)).toEqual([]);

    // Slid and weighed again.
    const again = await ok<Ticket>(
      enter(danUser, {
        ticketNumber: "A-101",
        axleGroups: axles(11_800, 33_700, 33_300),
        reweighOfId: ticket.id,
      }),
      201,
    );
    expect(again).toMatchObject({ weights: { verdict: "within", advice: null }, reweighOfId: ticket.id });
    expect(await ok(read(danUser, ticket.id))).toMatchObject({ reweighedById: again.id });
    await refused(enter(danUser, { grossLbs: 78_000, reweighOfId: ticket.id }), 409, "scale-ticket-state");
    await refused(
      send(danUser, "POST", `/v1/scale-tickets/${ticket.id}/void`, { reason: "x" }),
      409,
      "scale-ticket-state",
    );
    await finish(trip);
  });

  it("keeps a driver to their own trips, trucks and trailers", async () => {
    const mine = await rig(dan.id);
    const theirs = await rig(eve.id);
    const gross = { grossLbs: 70_000 };
    await refused(enter(danUser, { ...gross, tripId: theirs.trip.id }), 422, "link-unavailable");
    await refused(enter(danUser, { ...gross, truckId: theirs.truck.id }), 422, "link-unavailable");
    await refused(enter(danUser, { ...gross, trailerIds: [theirs.trailer.id] }), 422, "link-unavailable");
    await refused(enter(danUser, { ...gross, driverId: dan.id }), 403, "insufficient_scope");
    await refused(enter(billing, gross), 403, "insufficient_scope");
    const ticket = await ok<Ticket>(enter(danUser, { ...gross, trailerIds: [mine.trailer.id] }), 201);
    expect(ticket.weights.verdict).toBe("incomplete");
    await refused(read(eveUser, ticket.id), 404, "not-found");
    await refused(patch(eveUser, ticket.id, { grossLbs: 1 }), 404, "not-found");
    expect((await list(eveUser)).some((i) => i.id === ticket.id)).toBe(false);
    await refused(patch(danUser, ticket.id, { tripId: theirs.trip.id }), 422, "link-unavailable");
    await refused(
      patch(danUser, ticket.id, { truckId: theirs.truck.id, tripId: null }),
      422,
      "link-unavailable",
    );
    const other = await ok<Ticket>(enter(eveUser, gross), 201);
    await refused(enter(danUser, { ...gross, reweighOfId: other.id }), 422, "link-unavailable");
    await finish(mine.trip);
    await finish(theirs.trip);
  });

  it("refuses weights that don't add up, bad groups and bad times", async () => {
    const truck = await newTruck();
    const post = (extra: object) => enter(dispatcher, { truckId: truck.id, trailerIds: [], ...extra });
    await refused(post({}), 400, "validation");
    await refused(post({ grossLbs: 78_000, axleGroups: axles(12_000, 34_000, 30_000) }), 400, "validation");
    await ok(post({ grossLbs: 78_000, axleGroups: axles(12_000, 34_000, 31_500) }), 201);
    const [steer, drive, rear] = axles(12_000, 34_000, 34_000);
    await refused(post({ axleGroups: [drive, steer, rear] }), 400, "validation");
    await refused(post({ axleGroups: [steer, steer, drive] }), 400, "validation");
    await refused(post({ axleGroups: [{ ...steer, spreadFeet: 4 }, drive] }), 400, "validation");
    await refused(post({ axleGroups: [{ ...steer, gapFeet: 4 }, drive] }), 400, "validation");
    await refused(post({ grossLbs: 70_000, weighedAt: ago(-1) }), 400, "validation");
    await refused(post({ grossLbs: 70_000, truckId: NOBODY }), 422, "link-unavailable");
    await refused(post({ grossLbs: 70_000, driverId: NOBODY }), 422, "link-unavailable");
    await refused(enter(dispatcher, { grossLbs: 70_000 }), 400, "validation");
  });

  it("wants every axle group, so that none is left out of the check", async () => {
    const truck = await newTruck();
    const trailer = await newTrailer();
    const [steer, drive, rear] = axles(12_500, 34_000, 34_000);
    const post = (axleGroups: unknown[], trailerIds: string[] = []) =>
      enter(dispatcher, { truckId: truck.id, trailerIds, axleGroups });
    await refused(post([drive, rear]), 400, "validation");
    await refused(post([steer, rear]), 400, "validation");
    await refused(post([steer, drive], [trailer.id]), 400, "validation");
    const bobtail = await ok(post([steer, drive]), 201);
    await refused(patch(dispatcher, bobtail.id, { trailerIds: [trailer.id] }), 400, "validation");
    // Doubles say how many axles each trailer group has.
    await refused(post([steer, drive, rear, rear]), 400, "validation");
    // More than any truck weighs.
    const huge = [steer, drive, rear].map((g) => ({ ...g, weightLbs: 150_000 }));
    await refused(post(huge), 400, "validation");
    await refused(
      enter(dispatcher, { truckId: truck.id, grossLbs: 70_000, weighedAt: "0000-01-01T00:00:00Z" }),
      400,
      "validation",
    );
  });

  it("refuses the same paper twice until the first is voided", async () => {
    const truck = await newTruck();
    const paper = { truckId: truck.id, grossLbs: 70_000, scaleCompany: "CAT Scale", ticketNumber: "dup-1" };
    const first = await ok(enter(dispatcher, paper), 201);
    await refused(
      enter(dispatcher, { ...paper, scaleCompany: "cat scale", ticketNumber: "DUP-1" }),
      409,
      "scale-ticket-exists",
    );
    await ok(enter(dispatcher, { ...paper, scaleCompany: "Love's" }), 201);
    // A number alone doesn't say whose scale it was.
    for (let i = 0; i < 2; i++) {
      await ok(enter(dispatcher, { truckId: truck.id, grossLbs: 70_000, ticketNumber: "55" }), 201);
    }
    await ok(send(dispatcher, "POST", `/v1/scale-tickets/${first.id}/void`, { reason: "Wrong truck" }));
    await ok(enter(dispatcher, paper), 201);
  });

  it("answers a repeated Idempotency-Key once", async () => {
    const truck = await newTruck();
    const key = { "idempotency-key": "st-1" };
    const body = { truckId: truck.id, grossLbs: 70_000 };
    const a = await ok(enter(dispatcher, body, key), 201);
    const b = await ok(enter(dispatcher, body, key), 201);
    expect(b.id).toBe(a.id);
  });

  it("lets a truck's device enter its truck's, for whoever is seated", async () => {
    const { truck, trip } = await rig(dan.id);
    const elsewhere = await newTruck();
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    const ticket = await ok(enter(headers, { grossLbs: 70_000 }), 201);
    expect(ticket).toMatchObject({
      truckId: truck.id,
      tripId: trip.id,
      driverId: dan.id,
      onBehalfOf: [dan.id],
    });
    await refused(enter(headers, { grossLbs: 70_000, truckId: elsewhere.id }), 422, "link-unavailable");
    await refused(
      enter(headers, { grossLbs: 70_000, fee: { amount: 14.5, paidBy: "company" } }),
      403,
      "insufficient_scope",
    );
    await ok(read(danUser, ticket.id));
    // The driver reads it, but the device entered it.
    await refused(patch(danUser, ticket.id, { grossLbs: 71_000 }), 403, "forbidden");
    await ok(patch(headers, ticket.id, { grossLbs: 71_000 }));
    expect((await list(headers)).map((i) => i.id)).toEqual([ticket.id]);
    await finish(trip);
  });
});

describe("cargo weight and permits", () => {
  it("takes the cargo's weight from the latest empty ticket of the same truck and trailers", async () => {
    const truck = await newTruck();
    const [a, b] = [await newTrailer(), await newTrailer()];
    const weigh = (extra: object) => ok<Ticket>(enter(dispatcher, { truckId: truck.id, ...extra }), 201);
    await weigh({ grossLbs: 33_000, loaded: false, trailerIds: [a.id], weighedAt: ago(200) });
    const empty = await weigh({ grossLbs: 34_000, loaded: false, trailerIds: [a.id], weighedAt: ago(100) });
    await weigh({ grossLbs: 20_000, loaded: false, trailerIds: [b.id], weighedAt: ago(50) });
    await weigh({ grossLbs: 35_000, loaded: false, trailerIds: [a.id], weighedAt: ago(1) });
    const loaded = await weigh({ grossLbs: 76_000, trailerIds: [a.id], weighedAt: ago(10) });
    expect(loaded.cargo).toMatchObject({ weightLbs: 42_000, emptyTicketId: empty.id });
    expect((await weigh({ grossLbs: 76_000, trailerIds: [], weighedAt: ago(10) })).cargo).toBeNull();
    expect((await weigh({ grossLbs: 34_100, loaded: false, trailerIds: [a.id] })).cargo).toBeNull();
    await ok(send(dispatcher, "POST", `/v1/scale-tickets/${empty.id}/void`, { reason: "Misread" }));
    expect(await ok(read(dispatcher, loaded.id))).toMatchObject({ cargo: { weightLbs: 43_000 } });
  });

  it("names the empty ticket only to who may read it", async () => {
    const truck = await newTruck();
    const seat = (id: string) => ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [id] }));
    await seat(eve.id);
    const empty = await ok(enter(eveUser, { truckId: truck.id, grossLbs: 34_000, loaded: false }), 201);
    await seat(dan.id);
    const loaded = await ok(enter(danUser, { truckId: truck.id, grossLbs: 76_000 }), 201);
    expect(loaded.cargo).toEqual({ weightLbs: 42_000, emptyTicketId: null, emptyWeighedAt: null });
    expect(await ok(read(safety, loaded.id))).toMatchObject({ cargo: { emptyTicketId: empty.id } });
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [] }));
  });

  it("names the overweight permits in force when over", async () => {
    const truck = await newTruck();
    const permit = async (extra: object) =>
      ok(
        send(owner, "POST", "/v1/compliance/records", {
          kind: "permit",
          type: "oversize_overweight",
          truckId: truck.id,
          jurisdictions: ["TX"],
          ...extra,
        }),
        201,
      );
    const good = await permit({ validFrom: "2020-01-01", expiresOn: "2099-01-01" });
    await permit({ validFrom: "2020-01-01", expiresOn: "2020-02-01" });
    const ticket = await ok(enter(dispatcher, { truckId: truck.id, grossLbs: 95_000 }), 201);
    expect(ticket.overweightPermitIds).toEqual([good.id]);
    expect(await ok(enter(dispatcher, { truckId: truck.id, grossLbs: 70_000 }), 201)).toMatchObject({
      overweightPermitIds: [],
    });
  });
});

describe("fees and photos", () => {
  it("records the fee as a scale expense with the same photo, and lets the crew see it", async () => {
    const { truck, trip } = await rig(dan.id);
    const photo = await ok(
      upload(danUser, { type: "scale_ticket", links: [{ kind: "trip", id: trip.id }] }),
      201,
    );
    const ticket = await ok(
      enter(danUser, {
        grossLbs: 70_000,
        scaleCompany: "CAT Scale",
        documentIds: [photo.id],
        fee: { amount: 14.5, paidBy: "driver" },
      }),
      201,
    );
    expect(ticket).toMatchObject({ documentIds: [photo.id], expenseId: expect.any(String) });
    expect(await ok(send(dispatcher, "GET", `/v1/expenses/${ticket.expenseId}`))).toMatchObject({
      category: "scale",
      amount: 14.5,
      vendor: "CAT Scale",
      tripId: trip.id,
      truckId: truck.id,
      driverId: dan.id,
      documentIds: [photo.id],
    });
    // An expense of another category, or one that isn't the caller's, is not linked.
    const fuel = await ok(
      send(owner, "POST", "/v1/expenses", {
        category: "parking",
        amount: 5,
        paidBy: "company",
        truckId: truck.id,
      }),
      201,
    );
    await refused(patch(dispatcher, ticket.id, { expenseId: fuel.id }), 422, "link-unavailable");
    await refused(patch(danUser, ticket.id, { expenseId: fuel.id }), 422, "link-unavailable");
    await refused(patch(danUser, ticket.id, { documentIds: [NOBODY] }), 422, "link-unavailable");
    await finish(trip);
  });

  it("lets a driver attach a photo to a ticket they entered, and read the papers of their own", async () => {
    const { trip, load } = await rig(dan.id);
    const mine = await ok(enter(danUser, { grossLbs: 70_000 }), 201);
    const photo = await ok(
      upload(danUser, { type: "scale_ticket", links: [{ kind: "scaleTicket", id: mine.id }] }),
      201,
    );
    expect(await ok(read(danUser, mine.id))).toMatchObject({ documentIds: [photo.id] });
    const byOffice = await ok(enter(dispatcher, { grossLbs: 71_000, tripId: trip.id }), 201);
    const paper = await ok(
      upload(dispatcher, { type: "scale_ticket", links: [{ kind: "scaleTicket", id: byOffice.id }] }),
      201,
    );
    await ok(send(danUser, "GET", `/v1/documents/${paper.id}`));
    await refused(send(eveUser, "GET", `/v1/documents/${paper.id}`), 404, "not-found");
    const res = await upload(danUser, {
      type: "scale_ticket",
      links: [{ kind: "scaleTicket", id: byOffice.id }],
    });
    expect([403, 422]).toContain(res.status);
    // The paper counts as the trip's, so as the load's, until the ticket is voided.
    const papers = async () => (await documentsOfLoad(t.db, load.id)).map((d) => d.id);
    expect(await papers()).toContain(photo.id);
    await ok(send(danUser, "POST", `/v1/scale-tickets/${mine.id}/void`, { reason: "Misread" }));
    expect(await papers()).not.toContain(photo.id);
    // The photo stays the driver's to correct.
    await ok(send(danUser, "PATCH", `/v1/documents/${photo.id}`, { title: "Scale ticket" }));
    const late = await upload(danUser, {
      type: "scale_ticket",
      links: [{ kind: "scaleTicket", id: mine.id }],
    });
    expect([403, 422]).toContain(late.status);
    await finish(trip);
  });
});

describe("correcting and voiding", () => {
  it("changes the fields named, and writes the change to the journal", async () => {
    const truck = await newTruck();
    const ticket = await ok<Ticket>(
      enter(dispatcher, { truckId: truck.id, axleGroups: axles(12_000, 33_000, 33_000), city: "Joplin" }),
      201,
    );
    await refused(patch(dispatcher, ticket.id, { grossLbs: 60_000 }), 400, "validation");
    const changed = await ok<Ticket>(
      patch(dispatcher, ticket.id, { grossLbs: 79_000, axleGroups: axles(12_000, 34_500, 32_500) }),
    );
    expect(changed).toMatchObject({ grossLbs: 79_000, city: "Joplin", weights: { verdict: "over" } });
    const rows = await t.db.select().from(events).where(eq(events.entityId, ticket.id));
    expect(rows.map((r) => r.type).sort()).toEqual(["scale_ticket.created", "scale_ticket.updated"]);
    expect(rows.find((r) => r.type === "scale_ticket.updated")?.payload).toMatchObject({
      changed: ["grossLbs", "axleGroups"],
    });
    // Nothing changed: no event.
    await ok(patch(dispatcher, ticket.id, { grossLbs: 79_000 }));
    expect(await t.db.select().from(events).where(eq(events.entityId, ticket.id))).toHaveLength(2);
    const voided = await ok(
      send(dispatcher, "POST", `/v1/scale-tickets/${ticket.id}/void`, { reason: "Wrong truck" }),
    );
    expect(voided).toMatchObject({ voided: { reason: "Wrong truck" } });
    await ok(send(dispatcher, "POST", `/v1/scale-tickets/${ticket.id}/void`, { reason: "again" }));
    await refused(patch(dispatcher, ticket.id, { city: "Tulsa" }), 409, "scale-ticket-state");
    expect(await list(dispatcher, `&truckId=${truck.id}`)).toEqual([]);
    expect(await list(dispatcher, `&truckId=${truck.id}&voided=true`)).toHaveLength(1);
  });

  it("follows corrected axle weights and a corrected truck", async () => {
    const tandem = await newTruck({ axles: 3 });
    const single = await newTruck({ axles: 2 });
    const ticket = await ok<Ticket>(
      enter(dispatcher, { truckId: tandem.id, trailerIds: [], axleGroups: axles(12_000, 30_000, 34_000) }),
      201,
    );
    const spread = axles(12_000, 30_000, 34_000).map((g) =>
      g.kind === "drive" ? { ...g, spreadFeet: 4 } : g,
    );
    const wide = await ok(enter(dispatcher, { truckId: tandem.id, trailerIds: [], axleGroups: spread }), 201);
    await ok(patch(dispatcher, wide.id, { truckId: single.id }));
    expect(ticket.weights.verdict).toBe("within");
    const heavier = await ok<Ticket>(
      patch(dispatcher, ticket.id, { axleGroups: axles(12_500, 34_000, 34_000) }),
    );
    expect(heavier).toMatchObject({ grossLbs: 80_500, weights: { verdict: "over" } });
    await ok(patch(dispatcher, ticket.id, { axleGroups: axles(12_000, 30_000, 34_000) }));
    const moved = await ok<Ticket>(patch(dispatcher, ticket.id, { truckId: single.id }));
    expect(moved.weights.verdict).toBe("over");
    expect((moved.axleGroups as Array<{ axles: number }>).map((g) => g.axles)).toEqual([1, 1, 2]);
  });

  it("wants the trip named when the truck is not the trip's", async () => {
    const { trip } = await rig(dan.id);
    const ticket = await ok(enter(dispatcher, { tripId: trip.id, grossLbs: 70_000 }), 201);
    const other = await newTruck();
    await refused(patch(dispatcher, ticket.id, { truckId: other.id }), 400, "validation");
    expect(
      await ok(
        patch(dispatcher, ticket.id, { truckId: other.id, tripId: null, trailerIds: [], driverId: null }),
      ),
    ).toMatchObject({ truckId: other.id, tripId: null });
    await finish(trip);
  });

  it("puts a device's corrected entry down to whoever was seated then", async () => {
    const truck = await newTruck();
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [dan.id] }));
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    const ticket = await ok(enter(headers, { grossLbs: 70_000 }), 201);
    expect(ticket).toMatchObject({ driverId: dan.id, onBehalfOf: [dan.id] });
    expect(await ok(patch(headers, ticket.id, { weighedAt: ago(5) }))).toMatchObject({
      driverId: null,
      onBehalfOf: [],
    });
    await refused(read(danUser, ticket.id), 404, "not-found");
    // Nor does a driver move a ticket to a time they were not in the truck.
    const own = await ok(enter(danUser, { truckId: truck.id, trailerIds: [], grossLbs: 70_000 }), 201);
    await refused(patch(danUser, own.id, { weighedAt: ago(24 * 200) }), 422, "link-unavailable");
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [] }));
  });

  it("lets one of two reweighs of a ticket at once in", async () => {
    const truck = await newTruck();
    const first = await ok(
      enter(dispatcher, { truckId: truck.id, grossLbs: 81_000, weighedAt: ago(2) }),
      201,
    );
    const again = () => enter(dispatcher, { truckId: truck.id, grossLbs: 79_000, reweighOfId: first.id });
    const statuses = (await Promise.all([again(), again()])).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409]);
  });

  it("keeps a reweigh after, and of the same truck as, what it weighed again", async () => {
    const [truck, other] = [await newTruck(), await newTruck()];
    const at = (hours: number, extra: object = {}) =>
      enter(dispatcher, { truckId: truck.id, grossLbs: 70_000, weighedAt: ago(hours), ...extra });
    const first = await ok(at(5), 201);
    await refused(at(6, { reweighOfId: first.id }), 422, "link-unavailable");
    await refused(at(4, { reweighOfId: first.id, truckId: other.id }), 422, "link-unavailable");
    const second = await ok(at(4, { reweighOfId: first.id }), 201);
    await refused(patch(dispatcher, first.id, { weighedAt: ago(3) }), 422, "link-unavailable");
    await refused(patch(dispatcher, first.id, { truckId: other.id }), 422, "link-unavailable");
    await refused(patch(dispatcher, second.id, { weighedAt: ago(6) }), 422, "link-unavailable");
    await refused(patch(dispatcher, second.id, { reweighOfId: second.id }), 422, "link-unavailable");
  });

  it("lets a driver correct their own for a day, and the office any time", async () => {
    const { trip } = await rig(dan.id);
    const ticket = await ok(enter(danUser, { grossLbs: 70_000 }), 201);
    await ok(patch(danUser, ticket.id, { notes: "Full tanks" }));
    await t.db
      .update(scaleTicket)
      .set({ createdAt: sql`now() - interval '25 hours'` })
      .where(eq(scaleTicket.id, ticket.id));
    await refused(patch(danUser, ticket.id, { notes: "x" }), 403, "forbidden");
    await refused(
      send(danUser, "POST", `/v1/scale-tickets/${ticket.id}/void`, { reason: "x" }),
      403,
      "forbidden",
    );
    await ok(patch(safety, ticket.id, { notes: null }));
    await finish(trip);
  });
});

describe("the notice", () => {
  const notices = async () =>
    (
      await t.db.execute(
        sql`select id from job where kind = 'notifications.fanout' and payload->>'type' = 'scale_ticket.overweight'`,
      )
    ).rows.length;
  it("goes out once for a truck weighed over in the last day", async () => {
    const truck = await newTruck();
    const before = await notices();
    await ok(enter(dispatcher, { truckId: truck.id, grossLbs: 79_000 }), 201);
    await ok(enter(dispatcher, { truckId: truck.id, grossLbs: 82_000, weighedAt: ago(30) }), 201);
    expect(await notices()).toBe(before);
    const over = await ok(enter(dispatcher, { truckId: truck.id, grossLbs: 82_000 }), 201);
    expect(await notices()).toBe(before + 1);
    await ok(patch(dispatcher, over.id, { grossLbs: 83_000 }));
    expect(await notices()).toBe(before + 1);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/scale-tickets");
});
