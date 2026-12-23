import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events, facilityTip, facilityTipVote } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Tips about facilities: what one driver tells the next, who sees and changes
// them, and how the office hears of a doubtful one.

const PASSWORD = "correct horse battery";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Trip = Rec & { stops: Rec[] };
type Places = { items: Array<{ facilityId: string; facilityName: string; stopIds: string[]; tips: Rec[] }> };

let t: TestApp;
let owner: H;
let billing: H;
let ann: { id: string; h: H };
let bob: { id: string; h: H };
let cy: { id: string; h: H };
let n = 0;

beforeAll(async () => {
  t = await testApp({});
  const user = async (username: string, role: "owner" | "billing" | "driver") => {
    const { id } = await createUser(t, { username, password: PASSWORD, roles: [role] });
    return { principalId: id, h: (await accessTokenFor(t, username)).headers };
  };
  owner = (await user("ft-owner", "owner")).h;
  billing = (await user("ft-billing", "billing")).h;
  const driver = async (name: string) => {
    const { principalId } = await user(`ft-${name}`, "driver");
    const { id } = await ok(
      send(owner, "POST", "/v1/drivers", { name: `${name} Secretname`, principalId }),
      201,
    );
    // The token knows its driver from now on.
    return { id, h: (await accessTokenFor(t, `ft-${name}`)).headers };
  };
  ann = await driver("ann");
  bob = await driver("bob");
  cy = await driver("cy");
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
async function ok<T = Rec>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as T;
}
async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toMatch(new RegExp(`${slug}$`));
}

async function place() {
  n += 1;
  const address = { line1: `${n} Dock Rd`, city: "Memphis", state: "TN" };
  const body = { name: `Plant ${n}`, address, lat: 35, lng: -90 };
  return ok(send(owner, "POST", "/v1/facilities", body), 201);
}
async function newTrip(driverId: string, facilityId: string, dispatched = true) {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `T-${n}` }), 201);
  const trip = await ok<Trip>(
    send(owner, "POST", "/v1/trips", {
      driverId,
      truckId: truck.id,
      stops: [{ kind: "terminal", facilityId }],
    }),
    201,
  );
  if (dispatched) await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
  const at = `/v1/trips/${trip.id}/stops/${trip.stops[0]?.id}/tips`;
  return { trip, truck, at };
}
// Finish it, so that the driver can be sent out again.
const done = (trip: Trip) => {
  const now = new Date(Date.now() - 1000).toISOString();
  return ok(
    send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${trip.stops[0]?.id}`, {
      actualArrival: now,
      actualDeparture: now,
    }),
  );
};
const tips = async (h: H, trip: Rec) =>
  (await ok<Places>(send(h, "GET", `/v1/trips/${trip.id}/tips`))).items.flatMap((i) => i.tips);
const raised = async (type: string) =>
  (
    await t.db.execute<{ payload: { data: Rec; target: unknown } }>(
      sql`select payload from job where kind = 'notifications.fanout' and payload->>'type' = ${type} order by id`,
    )
  ).rows.map((r) => r.payload);

describe("leaving a tip", () => {
  it("shows it to the next driver sent there, not who left it, and to nobody else", async () => {
    const plant = await place();
    const a = await newTrip(ann.id, plant.id);
    const input = {
      topic: "entrance",
      text: "Gate is on Elm, not Dock Rd.",
      place: { lat: 35.001, lng: -90.002 },
    };
    const left = await ok(send(ann.h, "POST", a.at, input), 201);
    expect(left).toMatchObject({
      ...input,
      source: "crew",
      mine: true,
      canChange: true,
      status: "current",
    });
    await done(a.trip);
    const b = await newTrip(bob.id, plant.id);
    const seen = await ok<Places>(send(bob.h, "GET", `/v1/trips/${b.trip.id}/tips`));
    expect(seen.items).toMatchObject([
      {
        facilityId: plant.id,
        facilityName: plant.name,
        stopIds: [b.trip.stops[0]?.id],
        tips: [{ id: left.id, mine: false }],
      },
    ]);
    const text = JSON.stringify(seen);
    expect(text).not.toContain(ann.id);
    expect(text).not.toMatch(/Secretname|createdBy|driverId|tripId|votes/);
    expect((await send(cy.h, "GET", `/v1/trips/${b.trip.id}/tips`)).status).toBe(404);
    expect((await send(cy.h, "POST", b.at, input)).status).toBe(404);
    expect((await send(bob.h, "GET", "/v1/facility-tips")).status).toBe(403);
    // The office sees who.
    expect(await ok(send(owner, "GET", `/v1/facility-tips/${left.id}`))).toMatchObject({
      driverId: ann.id,
      tripId: a.trip.id,
      hidden: null,
      votes: [],
    });
    await done(b.trip);
  });

  it("takes only answers of the topic, and something to say", async () => {
    const { trip, at } = await newTrip(ann.id, (await place()).id);
    for (const bad of [
      { topic: "restroom", answer: "yes" },
      { topic: "entrance", answer: "none" },
      { topic: "entrance" },
      { topic: "other", text: "  " },
      { topic: "entrance", place: { lat: 35 } },
    ]) {
      await refused(send(ann.h, "POST", at, bad), 400, "validation");
    }
    await done(trip);
  });

  it("is for a stop the driver was sent to, lately", async () => {
    const plant = await place();
    const tip = { topic: "restroom", answer: "inside" };
    const early = await newTrip(ann.id, plant.id, false);
    await refused(send(ann.h, "POST", early.at, tip), 409, "tip-state");
    const { trip, at } = await newTrip(ann.id, plant.id);
    await done(trip);
    await ok(send(ann.h, "POST", at, tip), 201);
    await t.db.execute(sql`update trip_stop set actual_arrival = now() - interval '31 days',
      actual_departure = now() - interval '31 days' where trip_id = ${trip.id}`);
    await refused(send(ann.h, "POST", at, { topic: "scale", answer: "no" }), 409, "tip-state");
  });

  it("confirms an answer already there, and takes back a changed one", async () => {
    const plant = await place();
    const a = await newTrip(ann.id, plant.id);
    const yes = await ok(send(ann.h, "POST", a.at, { topic: "overnight_parking", answer: "yes" }), 201);
    // Said twice in a day: nothing more.
    await ok(send(ann.h, "POST", a.at, { topic: "overnight_parking", answer: "yes" }));
    expect(await t.db.select().from(facilityTipVote).where(eq(facilityTipVote.tipId, yes.id))).toHaveLength(
      1,
    );
    const b = await newTrip(bob.id, plant.id);
    expect(await ok(send(bob.h, "POST", b.at, { topic: "overnight_parking", answer: "yes" }))).toMatchObject({
      id: yes.id,
      confirmations: 1,
      myVote: "confirm",
      mine: false,
    });
    // The first to say it does not speak for those who confirmed it.
    const reviews = (await raised("facility_tip.review")).length;
    const no = await ok(send(ann.h, "POST", a.at, { topic: "overnight_parking", answer: "no" }), 201);
    expect(no).toMatchObject({ status: "disputed", doubts: ["conflicting"] });
    expect((await raised("facility_tip.review")).slice(reviews)).toMatchObject([
      { data: { tipId: no.id, reason: "conflicting" } },
    ]);
    // Bob changes his mind too: his word for "yes" goes with it.
    await ok(send(bob.h, "POST", b.at, { topic: "overnight_parking", answer: "no" }));
    expect((await tips(bob.h, b.trip)).map((x) => [x.id, x.status, x.confirmations])).toEqual([
      [no.id, "current", 1],
      [yes.id, "outdated", 0],
    ]);
    await done(a.trip);
    await done(b.trip);
  });

  it("counts the same word again once someone disagreed or the place moved", async () => {
    const plant = await place();
    const a = await newTrip(ann.id, plant.id);
    const b = await newTrip(bob.id, plant.id);
    const c = await newTrip(cy.id, plant.id);
    const tip = await ok(send(ann.h, "POST", a.at, { topic: "waiting", answer: "none" }), 201);
    const say = (h: H, at: string, verdict: string) =>
      ok(send(h, "POST", `${at}/${tip.id}/votes`, { verdict }));
    await say(bob.h, b.at, "confirm");
    expect(await say(cy.h, c.at, "outdated")).toMatchObject({ status: "disputed" });
    expect(await say(bob.h, b.at, "confirm")).toMatchObject({ status: "current" });
    const address = { ...(plant.address as Rec), line1: "77 Other Rd" };
    await ok(send(owner, "PATCH", `/v1/facilities/${plant.id}`, { address }));
    expect((await tips(bob.h, b.trip))[0]).toMatchObject({ doubts: ["moved"] });
    expect(await say(bob.h, b.at, "confirm")).toMatchObject({ status: "current" });
    for (const x of [a, b, c]) await done(x.trip);
  });

  it("does not deadlock with an edit of the same trip", async () => {
    const plant = await place();
    const { trip, truck, at } = await newTrip(ann.id, plant.id);
    const device = await enrol(t, owner, { truckId: truck.id, name: "Tablet" });
    const tablet = (await unlock(t.app, device.device.id, device.secret)).headers;
    const stops = [0, 1, 2, 3].map((i) => ({ kind: "terminal", facilityId: plant.id, label: `S${i}` }));
    for (let round = 0; round < 12; round++) {
      const got = await Promise.all([
        send(owner, "PATCH", `/v1/trips/${trip.id}`, {
          stops: [{ id: trip.stops[0]?.id }, ...stops.slice(0, 1 + (round % 4))],
        }),
        ...[1, 2, 3].map((i) => send(tablet, "POST", at, { topic: "other", text: `R${round} ${i}` })),
      ]);
      expect(got.map((r) => r.status)).toEqual([200, 201, 201, 201]);
    }
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, { stops: [{ id: trip.stops[0]?.id }] }));
    await done(trip);
  });

  it("works from the truck's tablet, as the one driver seated", async () => {
    const plant = await place();
    const { trip, truck, at } = await newTrip(ann.id, plant.id);
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [ann.id] }));
    const device = await enrol(t, owner, { truckId: truck.id, name: "Tablet" });
    const tablet = (await unlock(t.app, device.device.id, device.secret)).headers;
    // Off unless the company wants photos from tablets.
    await ok(send(owner, "PATCH", `/v1/trucks/${truck.id}/tablet-settings`, { photos: true }));
    const tip = await ok(send(tablet, "POST", at, { topic: "lumper", answer: "required" }), 201);
    expect(tip).toMatchObject({ mine: true, source: "crew" });
    const photo = (h: H) => {
      const form = new FormData();
      form.set("metadata", JSON.stringify({ type: "photo", links: [{ kind: "facilityTip", id: tip.id }] }));
      form.append("page", new Blob([JPEG]), "x.jpg");
      return t.app.request("/v1/documents", { method: "POST", headers: h, body: form });
    };
    await ok(photo(ann.h), 201);
    // The same person on their phone.
    expect((await tips(ann.h, trip))[0]).toMatchObject({ id: tip.id, mine: true, canChange: true });
    expect(await ok(send(owner, "GET", `/v1/facility-tips/${tip.id}`))).toMatchObject({
      driverId: ann.id,
      onBehalfOf: [ann.id],
    });
    // Someone else in the seat did not leave it.
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [bob.id] }));
    await refused(photo(tablet), 403, "forbidden");
    await done(trip);
  });

  it("replays an Idempotency-Key", async () => {
    const { trip, at } = await newTrip(ann.id, (await place()).id);
    const h = { ...ann.h, "idempotency-key": "tip-once" };
    const first = await ok(send(h, "POST", at, { topic: "other", text: "Bring quarters." }), 201);
    expect((await ok(send(h, "POST", at, { topic: "other", text: "Bring quarters." }), 201)).id).toBe(
      first.id,
    );
    expect(await tips(ann.h, trip)).toHaveLength(1);
    await done(trip);
  });
});

describe("saying a tip is right or not", () => {
  it("disputes, then outdates it, and tells the office once", async () => {
    const plant = await place();
    const a = await newTrip(ann.id, plant.id);
    const tip = await ok(send(ann.h, "POST", a.at, { topic: "check_in", text: "Window 3" }), 201);
    const before = (await raised("facility_tip.review")).length;
    const b = await newTrip(bob.id, plant.id);
    const c = await newTrip(cy.id, plant.id);
    const vote = (h: H, at: string, body: unknown) => send(h, "POST", `${at}/${tip.id}/votes`, body);
    expect(await ok(vote(bob.h, b.at, { verdict: "outdated", note: "Now an app" }))).toMatchObject({
      status: "disputed",
      doubts: ["reported"],
      reports: 1,
      myVote: "outdated",
    });
    expect(await ok(vote(cy.h, c.at, { verdict: "outdated" }))).toMatchObject({
      status: "outdated",
      reports: 2,
    });
    const told = (await raised("facility_tip.review")).slice(before);
    expect(told).toHaveLength(1);
    expect(told[0]?.data).toMatchObject({ facilityId: plant.id, reason: "reported", topic: "check_in" });
    // The note is for the office.
    expect(JSON.stringify(await tips(cy.h, c.trip))).not.toContain("Now an app");
    const office = await ok(send(owner, "GET", `/v1/facility-tips/${tip.id}`));
    expect(office).toMatchObject({
      needsReview: true,
      votes: [{ note: "Now an app", driverId: bob.id }, {}],
    });

    // Another facility's tip is not at this stop.
    const other = await newTrip(ann.id, (await place()).id, false);
    await refused(
      send(owner, "POST", `${other.at}/${tip.id}/votes`, { verdict: "confirm" }),
      409,
      "tip-state",
    );
    const elsewhere = await place();
    await done(b.trip);
    const d = await newTrip(bob.id, elsewhere.id);
    await refused(vote(bob.h, d.at, { verdict: "confirm" }), 404, "not-found");
    for (const x of [a, c, d]) await done(x.trip);
  });
});

describe("a hazard", () => {
  it("tells the office, and every other crew on the way there, at once", async () => {
    const plant = await place();
    const a = await newTrip(ann.id, plant.id);
    const b = await newTrip(bob.id, plant.id);
    const c = await newTrip(cy.id, plant.id);
    await done(c.trip);
    const [reviews, warnings] = [await raised("facility_tip.review"), await raised("facility_tip.hazard")];
    const text = "Low wire over the north gate";
    const tip = await ok(send(ann.h, "POST", a.at, { topic: "hazard", text }), 201);
    expect((await raised("facility_tip.review")).slice(reviews.length)).toMatchObject([
      { data: { reason: "hazard", text } },
    ]);
    expect((await raised("facility_tip.hazard")).slice(warnings.length)).toMatchObject([
      { data: { tripId: b.trip.id, text, facilityName: plant.name }, target: { who: "crew" } },
    ]);
    // First of all, whatever else there is; and not voted away.
    await ok(send(ann.h, "POST", a.at, { topic: "restroom", answer: "inside" }), 201);
    for (const x of [a, b, c]) {
      const h = x === a ? ann.h : x === b ? bob.h : cy.h;
      await ok(send(h, "POST", `${x.at}/${tip.id}/votes`, { verdict: "outdated" }));
    }
    expect((await tips(bob.h, b.trip))[0]).toMatchObject({ id: tip.id, status: "disputed", reports: 3 });
    for (const x of [a, b]) await done(x.trip);
  });

  it("warns crews when the office makes a tip one", async () => {
    const plant = await place();
    const a = await newTrip(ann.id, plant.id);
    const b = await newTrip(bob.id, plant.id);
    const before = (await raised("facility_tip.hazard")).length;
    const tip = await ok(send(ann.h, "POST", a.at, { topic: "other", text: "Pothole by dock 3" }), 201);
    expect(await raised("facility_tip.hazard")).toHaveLength(before);
    await ok(send(owner, "PATCH", `/v1/facility-tips/${tip.id}`, { topic: "hazard" }));
    expect((await raised("facility_tip.hazard")).slice(before)).toMatchObject([
      { data: { tripId: b.trip.id, text: "Pothole by dock 3" } },
    ]);
    for (const x of [a, b]) await done(x.trip);
  });
});

describe("the office", () => {
  it("finds what needs it, and corrects, checks, hides and restores", async () => {
    const plant = await place();
    const a = await newTrip(ann.id, plant.id);
    const b = await newTrip(bob.id, plant.id);
    const yes = await ok(send(ann.h, "POST", a.at, { topic: "scale", answer: "yes" }), 201);
    const no = await ok(send(bob.h, "POST", b.at, { topic: "scale", answer: "no" }), 201);
    const calm = await ok(send(bob.h, "POST", b.at, { topic: "restroom", answer: "portable" }), 201);
    expect(no).toMatchObject({ status: "disputed", doubts: ["conflicting"] });
    const queue = async () =>
      (
        await ok<{ items: Rec[]; nextCursor: string | null }>(
          send(owner, "GET", `/v1/facility-tips?facilityId=${plant.id}&needsReview=true`),
        )
      ).items.map((i) => i.id);
    expect(await queue()).toEqual([yes.id, no.id]);
    const one = await ok<{ items: Rec[]; nextCursor: string }>(
      send(owner, "GET", `/v1/facility-tips?facilityId=${plant.id}&needsReview=true&limit=1`),
    );
    expect(one.items.map((i) => i.id)).toEqual([yes.id]);
    expect(one.nextCursor).toBeTruthy();
    const patch = (h: H, id: string, body: unknown) => send(h, "PATCH", `/v1/facility-tips/${id}`, body);
    expect((await patch(billing, yes.id, { checked: true })).status).toBe(403);
    expect(await ok(patch(owner, yes.id, { checked: true }))).toMatchObject({
      status: "current",
      needsReview: false,
    });
    await refused(patch(owner, no.id, { hidden: true }), 400, "validation");
    expect(await ok(patch(owner, no.id, { hidden: true, hiddenReason: "Wrong plant" }))).toMatchObject({
      hidden: { reason: "Wrong plant" },
    });
    expect(await queue()).toEqual([]);
    expect((await tips(bob.h, b.trip)).map((x) => x.id)).toEqual(
      [yes.id, calm.id].sort((x) => (x === calm.id ? -1 : 1)),
    );
    await refused(send(bob.h, "POST", `${b.at}/${no.id}/votes`, { verdict: "confirm" }), 404, "not-found");
    expect(await ok(patch(owner, no.id, { hidden: false }))).toMatchObject({ hidden: null });
    // A correction starts afresh, and is in the journal with old and new.
    expect(await ok(patch(owner, no.id, { answer: "yes", text: "By the exit" }))).toMatchObject({
      answer: "yes",
      status: "current",
      source: "crew",
    });
    await refused(patch(owner, no.id, { topic: "restroom" }), 400, "validation");
    const rows = await t.db.select().from(events).where(eq(events.entityId, no.id)).orderBy(events.id);
    expect(rows.map((r) => r.type)).toEqual([
      "facility_tip.created",
      ...Array(3).fill("facility_tip.updated"),
    ]);
    expect(rows.at(-1)?.payload).toMatchObject({
      before: { answer: "no", text: null },
      after: { answer: "yes", text: "By the exit" },
    });
    for (const x of [a, b]) await done(x.trip);
  });

  it("leaves its own, which count as checked", async () => {
    const plant = await place();
    const tip = await ok(
      send(owner, "POST", "/v1/facility-tips", {
        facilityId: plant.id,
        topic: "hazard",
        text: "Soft shoulder",
      }),
      201,
    );
    expect(tip).toMatchObject({ source: "office", needsReview: false, tripId: null });
    // An answer a driver gave already is checked by the office giving it too.
    const { trip, at } = await newTrip(ann.id, plant.id);
    const lumper = await ok(send(ann.h, "POST", at, { topic: "lumper", answer: "optional" }), 201);
    const same = { facilityId: plant.id, topic: "lumper", answer: "optional" };
    const checked = await ok(send(owner, "POST", "/v1/facility-tips", same));
    expect(checked).toMatchObject({ id: lumper.id });
    expect(checked.checkedAt).toBeTruthy();
    await done(trip);
    expect(
      (await send(billing, "POST", "/v1/facility-tips", { facilityId: plant.id, topic: "other", text: "x" }))
        .status,
    ).toBe(403);
    await refused(
      send(owner, "POST", "/v1/facility-tips", { facilityId: tip.id, topic: "other", text: "x" }),
      404,
      "not-found",
    );
    await refused(send(owner, "DELETE", `/v1/facilities/${plant.id}`), 409, "facility-in-use");
  });

  it("sees every tip put in doubt when the facility moves", async () => {
    const plant = await place();
    const { trip, at } = await newTrip(ann.id, plant.id);
    await ok(send(ann.h, "POST", at, { topic: "waiting", answer: "nearby" }), 201);
    const address = plant.address as Rec;
    const move = (line1: string, line2: string | null) =>
      ok(send(owner, "PATCH", `/v1/facilities/${plant.id}`, { address: { ...address, line1, line2 } }));
    await move(address.line1 as string, "Suite 2");
    expect((await tips(ann.h, trip))[0]).toMatchObject({ status: "current" });
    await move("900 New Rd", null);
    expect((await tips(ann.h, trip))[0]).toMatchObject({ status: "disputed", doubts: ["moved"] });
    await done(trip);
  });
});

describe("the one who left a tip", () => {
  it("rewords or withdraws it for a day, until the office checks it", async () => {
    const plant = await place();
    const { trip, at } = await newTrip(ann.id, plant.id);
    const leave = async () => (await ok(send(ann.h, "POST", at, { topic: "other", text: "First" }), 201)).id;
    const patch = (h: H, id: string, body: unknown) => send(h, "PATCH", `/v1/facility-tips/${id}`, body);
    const id = await leave();
    const now = await ok(patch(ann.h, id, { text: "Second" }));
    expect(now).toMatchObject({ text: "Second" });
    expect(now).not.toHaveProperty("createdBy");
    await refused(patch(bob.h, id, { text: "Mine" }), 404, "not-found");
    await refused(patch(ann.h, id, { checked: true }), 403, "insufficient-scope|insufficient_scope");
    await ok(patch(ann.h, id, { hidden: true }));
    expect(await tips(ann.h, trip)).toEqual([]);
    await refused(patch(ann.h, id, { text: "Third" }), 403, "forbidden");
    const checked = await leave();
    await ok(patch(owner, checked, { checked: true }));
    await refused(patch(ann.h, checked, { text: "Third" }), 403, "forbidden");
    const old = await leave();
    await t.db
      .update(facilityTip)
      .set({ createdAt: new Date(Date.now() - 25 * 3_600_000) })
      .where(eq(facilityTip.id, old));
    await refused(patch(ann.h, old, { text: "Third" }), 403, "forbidden");
    await done(trip);
  });

  it("adds a photo that the next driver sees while the tip is up", async () => {
    const plant = await place();
    const a = await newTrip(ann.id, plant.id);
    const tip = await ok(send(ann.h, "POST", a.at, { topic: "entrance", text: "This gate" }), 201);
    const about = { kind: "facilityTip", id: tip.id };
    const links = [about, { kind: "trip", id: a.trip.id }];
    const upload = (h: H, type: string) => {
      const form = new FormData();
      form.set("metadata", JSON.stringify({ type, links, notes: "Ann took it" }));
      form.append("page", new Blob([JPEG]), "gate.jpg");
      return t.app.request("/v1/documents", { method: "POST", headers: h, body: form });
    };
    await refused(upload(bob.h, "photo"), 403, "forbidden");
    await refused(upload(ann.h, "other"), 403, "forbidden");
    const photo = await ok(upload(ann.h, "photo"), 201);
    const file = `/v1/documents/${photo.id}/pages/1/content`;
    expect((await send(bob.h, "GET", file)).status).toBe(404);
    const b = await newTrip(bob.id, plant.id);
    expect((await tips(bob.h, b.trip))[0]).toMatchObject({ photoIds: [photo.id] });
    expect((await send(bob.h, "GET", file)).status).toBe(200);
    // Not who took it, nor on which trip.
    expect(await ok(send(bob.h, "GET", `/v1/documents/${photo.id}`))).toMatchObject({
      links: [about],
      onBehalfOf: null,
      uploadedBy: null,
      notes: null,
      pages: [{ filename: null }],
    });
    expect((await send(bob.h, "GET", file)).headers.get("content-disposition")).not.toContain("gate");
    expect((await send(cy.h, "GET", file)).status).toBe(404);
    await ok(send(owner, "PATCH", `/v1/facility-tips/${tip.id}`, { hidden: true, hiddenReason: "Private" }));
    expect((await send(bob.h, "GET", file)).status).toBe(404);
    expect((await send(owner, "GET", file)).status).toBe(200);
    for (const x of [a, b]) await done(x.trip);
  });
});

it("limits how many one driver leaves in an hour", async () => {
  const { trip, at } = await newTrip(cy.id, (await place()).id);
  const [mine] = await t.db
    .select()
    .from(facilityTipVote)
    .where(eq(facilityTipVote.driverId, cy.id))
    .limit(1);
  const tip = await ok(send(cy.h, "POST", at, { topic: "other", text: "One" }), 201);
  await t.db.execute(sql`insert into facility_tip_vote (id, tip_id, verdict, created_by, at)
    select gen_random_uuid(), ${tip.id}, 'confirm', ${mine?.createdBy}, now() from generate_series(1, 60)`);
  await refused(send(cy.h, "POST", at, { topic: "other", text: "Two" }), 429, "too-many-requests");
  await done(trip);
});

it("stays off the public tracking page", async () => {
  const plant = await place();
  await ok(
    send(owner, "POST", "/v1/facility-tips", { facilityId: plant.id, topic: "other", text: "TIPTEXT" }),
    201,
  );
  const customer = await ok(send(owner, "POST", "/v1/customers", { name: "Tip Broker" }), 201);
  const stop = (type: string, day: string) => ({
    type,
    facilityId: plant.id,
    appointmentStart: `2027-03-${day}T08:00`,
  });
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId: customer.id,
      stops: [stop("pickup", "01"), stop("delivery", "02")],
    }),
    201,
  );
  await ok(send(owner, "PATCH", `/v1/loads/${load.id}/tracking`, { enabled: true }));
  const link = await ok(
    send(owner, "POST", `/v1/loads/${load.id}/tracking/links`, { kind: "link", label: "Broker" }),
    201,
  );
  const token = new URL(link.url as string).pathname.split("/").at(-1);
  const seen = await (await send({}, "GET", `/v1/tracking/${token}`)).text();
  expect(seen).toContain("Memphis");
  expect(seen).not.toContain("TIPTEXT");
});
