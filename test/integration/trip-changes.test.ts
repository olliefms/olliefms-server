import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { principal, tripPlan, tripPlanDriver } from "../../src/db/schema/index.js";
import { lockFleet } from "../../src/fleet/common.js";
import type { Role } from "../../src/idp/roles.js";
import { createJobRunner, type JobRunner, RetryableJobError } from "../../src/jobs/runner.js";
import { fanoutHandler } from "../../src/notifications/fanout.js";
import { planHandler, planTrips } from "../../src/trips/planJob.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A trip changes, its drivers are told what is new and say they know, and the
// office sees who has not (docs/design/trip-changes.md).

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Side = { text: string | null; start: string | null } | null;
type Change = { what: string; stopId: string | null; was: Side; now: Side };
type Waiting = {
  tripId: string;
  driver: { id: string; name: string };
  version: number;
  what: string;
  changes: Change[];
};
type Confirmation = {
  driver: { id: string };
  onTrip: boolean;
  waiting: { what: string; changes: Change[] } | null;
  confirmed: { version: number; via: string } | null;
};
type Note = { type: string; body: string; payload: Record<string, unknown> };

let t: TestApp;
let runner: JobRunner;
const as = {} as Record<"owner" | "dispatcher" | "dan" | "eve" | "ownerop", H>;
const driverId = {} as Record<"dan" | "eve" | "ownerop", string>;
let customerId: string;
let from: string;
let to: string;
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
const status = async (res: Response | Promise<Response>) => (await res).status;
const drain = async () => {
  while (await runner.runOnce()) {}
};

const place = async (name: string, extra: Record<string, unknown> = {}) =>
  (
    await ok(
      send(as.owner, "POST", "/v1/facilities", {
        name,
        address: { line1: "1 Main St", city: "X", state: "TN" },
        lat: 35.1,
        lng: -90,
        timezone: "America/Chicago",
        ...extra,
      }),
      201,
    )
  ).id;

beforeAll(async () => {
  t = await testApp();
  runner = createJobRunner({
    db: t.db,
    log: { log() {}, warn() {}, error() {} },
    handlers: [fanoutHandler(t.db, { config: t.config.notifications }), planHandler(t.db)],
  });
  for (const [who, roles] of [
    ["owner", ["owner"]],
    ["dispatcher", ["dispatcher"]],
    ["dan", ["driver"]],
    ["eve", ["driver"]],
    ["ownerop", ["owner", "driver"]],
  ] as Array<[keyof typeof as, Role[]]>) {
    await createUser(t, { username: `tc-${who}`, password: PASSWORD, roles });
    as[who] = (await accessTokenFor(t, `tc-${who}`)).headers;
  }
  for (const who of ["dan", "eve", "ownerop"] as const) {
    const [p] = await t.db
      .select()
      .from(principal)
      .where(eq(principal.username, `tc-${who}`));
    driverId[who] = (
      await ok(send(as.owner, "POST", "/v1/drivers", { name: who, principalId: p?.id }), 201)
    ).id;
    as[who] = (await accessTokenFor(t, `tc-${who}`)).headers;
    await ok(send(as[who], "GET", "/v1/notifications"));
  }
  customerId = (await ok(send(as.owner, "POST", "/v1/customers", { name: "Acme" }), 201)).id;
  from = await place("From DC");
  to = await place("To DC");
});
afterAll(async () => {
  await t?.stop();
});

async function trip(over: Record<string, unknown> = {}) {
  n += 1;
  const truck = await ok(send(as.owner, "POST", "/v1/trucks", { unitNumber: `TC-${n}` }), 201);
  const load = await ok(
    send(as.owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: from, appointmentStart: "2030-01-01T08:00" },
        { type: "delivery", facilityId: to, appointmentStart: "2030-01-01T16:00" },
      ],
      rateItems: [{ type: "linehaul", amount: 4321 }],
    }),
    201,
  );
  const made = await ok(
    send(as.dispatcher, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId: driverId.dan,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
      ...over,
    }),
    201,
  );
  const sent = await dispatch(made.id);
  return { id: made.id, truckId: truck.id, load, stops: sent.stops as Rec[] };
}
const dispatch = (id: string) => ok(send(as.dispatcher, "PUT", `/v1/trips/${id}/dispatch`));
const undispatch = (id: string) => ok(send(as.dispatcher, "DELETE", `/v1/trips/${id}/dispatch`));
const edit = (id: string, body: unknown, h = as.dispatcher) => ok(send(h, "PATCH", `/v1/trips/${id}`, body));
const waiting = async (h: H, id: string) =>
  (await ok<{ items: Waiting[] }>(send(h, "GET", "/v1/me/trip-changes"))).items.filter(
    (i) => i.tripId === id,
  );
const only = async (h: H, id: string) => {
  const items = await waiting(h, id);
  expect(items).toHaveLength(1);
  return items[0] as Waiting;
};
const gotIt = (h: H, id: string, version: number, extra: Record<string, unknown> = {}) =>
  send(h, "PUT", `/v1/me/trip-changes/${id}`, { version, ...extra });
const office = async (id: string) =>
  await ok<{ planVersion: number; confirmations: Confirmation[] }>(
    send(as.dispatcher, "GET", `/v1/trips/${id}`),
  );
const notes = async (h: H, id: string, type = "trip.changed") => {
  await drain();
  return (
    await ok<{ items: Note[] }>(send(h, "GET", "/v1/notifications?limit=100&order=newest"))
  ).items.filter((i) => i.type === type && i.payload.tripId === id);
};
// Frees the drivers for the next test.
const over = async (id: string) => {
  await undispatch(id);
  await drain();
};

afterEach(async () => {
  await t.db.execute(
    sql`update trip set dispatched_at = null, dispatched_by = null where status = 'dispatched'`,
  );
});

describe("one driver", () => {
  it("is shown old beside new, confirms, and is asked again only of what is newer", async () => {
    const x = await trip();
    expect(await waiting(as.dan, x.id)).toEqual([]);
    expect(await office(x.id)).toMatchObject({
      planVersion: 1,
      confirmations: [{ onTrip: true, waiting: null, confirmed: null }],
    });
    await edit(x.id, { notes: "Use gate 2" });
    const first = await only(as.dan, x.id);
    expect(first).toMatchObject({
      version: 2,
      what: "changed",
      changes: [{ what: "trip_notes", was: null, now: { text: "Use gate 2" } }],
    });
    // The trip moves on between the look and the tap.
    await edit(x.id, { notes: "Use gate 3" });
    const left = await ok<{ items: Waiting[] }>(gotIt(as.dan, x.id, first.version));
    expect(left.items).toMatchObject([
      { version: 3, changes: [{ was: { text: "Use gate 2" }, now: { text: "Use gate 3" } }] },
    ]);
    expect((await office(x.id)).confirmations).toMatchObject([
      { waiting: { what: "changed" }, confirmed: { version: 2, via: "app" } },
    ]);
    expect((await ok<{ items: Waiting[] }>(gotIt(as.dan, x.id, 3))).items).toEqual([]);
    // Sent late, or twice.
    await ok(gotIt(as.dan, x.id, 2));
    await ok(gotIt(as.dan, x.id, 3));
    expect((await office(x.id)).confirmations).toMatchObject([{ waiting: null, confirmed: { version: 3 } }]);
    expect(await status(gotIt(as.dan, x.id, 4))).toBe(400);
    expect(await status(gotIt(as.eve, x.id, 3))).toBe(404);
    await over(x.id);
  });

  it("is asked nothing of a change taken back, or one the crew isn't told of", async () => {
    const x = await trip();
    await edit(x.id, { notes: "Oops" });
    expect(await waiting(as.dan, x.id)).toHaveLength(1);
    await edit(x.id, { notes: null });
    expect(await waiting(as.dan, x.id)).toEqual([]);
    const { planVersion } = await office(x.id);
    await edit(x.id, { internalNotes: "Broker is slow to pay" });
    expect((await office(x.id)).planVersion).toBe(planVersion);
    expect(await waiting(as.dan, x.id)).toEqual([]);
    await over(x.id);
  });

  it("hears of a trip taken back, sent again and cancelled", async () => {
    const x = await trip();
    await undispatch(x.id);
    expect(await only(as.dan, x.id)).toMatchObject({ what: "taken_back", changes: [] });
    // Sent the same again before they looked: nothing is new.
    await dispatch(x.id);
    expect(await waiting(as.dan, x.id)).toEqual([]);
    await ok(send(as.dispatcher, "PUT", `/v1/trips/${x.id}/cancellation`, { reason: "weather" }));
    const ended = await only(as.dan, x.id);
    expect(ended.what).toBe("cancelled");
    await t.db.execute(sql`update trip set cancelled_at = now() - interval '8 days' where id = ${x.id}`);
    await t.db.execute(sql`update trip_plan set at = now() - interval '8 days' where trip_id = ${x.id}`);
    expect(await waiting(as.dan, x.id)).toEqual([]);
    await ok(gotIt(as.dan, x.id, ended.version));
    expect((await notes(as.dan, x.id)).map((i) => i.payload.change)).toEqual(["cancelled", "undispatched"]);
    expect(await notes(as.dan, x.id, "trip.dispatched")).toHaveLength(2);
  });

  it("who made the change is neither asked nor told", async () => {
    const x = await trip({ driverId: driverId.ownerop });
    expect(await notes(as.ownerop, x.id, "trip.dispatched")).toHaveLength(1);
    await edit(x.id, { notes: "Mine" }, as.ownerop);
    expect(await waiting(as.ownerop, x.id)).toEqual([]);
    expect(await notes(as.ownerop, x.id)).toEqual([]);
    await edit(x.id, { notes: "Theirs" });
    expect(await waiting(as.ownerop, x.id)).toHaveLength(1);
    // Something of somebody else's is outstanding: their own edit does not hide it.
    await edit(x.id, { notes: "Mine again" }, as.ownerop);
    expect(await waiting(as.ownerop, x.id)).toHaveLength(1);
    expect(await notes(as.ownerop, x.id)).toHaveLength(1);
    await over(x.id);
  });
});

describe("two drivers", () => {
  it("each confirm for themselves, and one taken off still says so", async () => {
    const x = await trip({ coDriverId: driverId.eve });
    await edit(x.id, { notes: "Both of you" });
    await ok(gotIt(as.dan, x.id, 2));
    expect(await waiting(as.dan, x.id)).toEqual([]);
    expect(await waiting(as.eve, x.id)).toHaveLength(1);
    await edit(x.id, { coDriverId: null });
    expect(await only(as.eve, x.id)).toMatchObject({ what: "reassigned", changes: [] });
    expect(await only(as.dan, x.id)).toMatchObject({ changes: [{ what: "drivers" }] });
    expect(await status(send(as.eve, "GET", `/v1/trips/${x.id}`))).toBe(404);
    const eves = async () => (await office(x.id)).confirmations.find((c) => c.driver.id === driverId.eve);
    expect(await eves()).toMatchObject({ onTrip: false, waiting: { what: "reassigned" } });
    await ok(gotIt(as.eve, x.id, 3));
    expect(await eves()).toBeUndefined();
    expect((await notes(as.eve, x.id)).map((i) => i.payload.change)).toEqual(["reassigned", "details"]);
    // Back on it: a new trip to her.
    await edit(x.id, { coDriverId: driverId.eve });
    expect(await waiting(as.eve, x.id)).toEqual([]);
    expect(await notes(as.eve, x.id, "trip.dispatched")).toHaveLength(2);
    await over(x.id);
  });

  it("on a tablet, one tap is one named driver's", async () => {
    const x = await trip({ coDriverId: driverId.eve });
    const { device, secret } = await enrol(t, as.owner, { truckId: x.truckId, name: "Cab" });
    const cab = (await unlock(t.app, device.id, secret)).headers;
    const version = async () => (await ok(send(cab, "GET", "/v1/me/changes"))).trip;
    const v1 = await version();
    await edit(x.id, { notes: "Fuel first" });
    const v2 = await version();
    expect(v2).not.toBe(v1);
    expect(await waiting(cab, x.id)).toHaveLength(2);
    expect(await status(gotIt(cab, x.id, 2))).toBe(400);
    expect(await status(gotIt(cab, x.id, 2, { driverId: driverId.ownerop }))).toBe(404);
    expect((await ok<{ items: Waiting[] }>(gotIt(cab, x.id, 2, { driverId: driverId.eve }))).items).toEqual(
      [],
    );
    expect(await version()).not.toBe(v2);
    expect((await waiting(cab, x.id)).map((i) => i.driver.id)).toEqual([driverId.dan]);
    expect(
      (await office(x.id)).confirmations.find((c) => c.driver.id === driverId.eve)?.confirmed,
    ).toMatchObject({ version: 2, via: "tablet" });
    // With one driver there is nothing to name.
    await edit(x.id, { coDriverId: null });
    await ok(gotIt(cab, x.id, 3));
    expect(await waiting(cab, x.id)).toEqual([]);
    const other = await trip({ driverId: driverId.ownerop });
    expect(await status(gotIt(cab, other.id, 1))).toBe(404);
    await over(other.id);
    await over(x.id);
  });
});

describe("a change made elsewhere", () => {
  it("on the load reaches the crew with old and new times, and no money", async () => {
    const x = await trip();
    const [pickup, delivery] = x.load.stops as Rec[];
    const stops = [
      {
        id: pickup?.id,
        type: "pickup",
        facilityId: from,
        appointmentStart: "2030-01-01T10:30",
        reference: "PU-77",
      },
      { id: delivery?.id, type: "delivery", facilityId: to, appointmentStart: "2030-01-01T16:00" },
    ];
    await ok(send(as.owner, "PATCH", `/v1/loads/${x.load.id}`, { stops }));
    await drain();
    const item = await only(as.dan, x.id);
    expect(item.changes.map((c) => c.what)).toEqual(["appointment", "reference"]);
    expect(item.changes[0]).toMatchObject({
      was: { start: expect.stringContaining("T08:00") },
      now: { start: expect.stringContaining("T10:30") },
    });
    const [note] = await notes(as.dan, x.id);
    expect(note?.body).toBe("From DC: now Tue, Jan 1, 10:30 AM. New number for From DC");
    expect(note?.payload).toMatchObject({ version: 2, change: "stops", changeCount: 2 });
    // A pickup number releases freight, and a push shows on a locked phone.
    expect(JSON.stringify(note)).not.toContain("PU-77");
    // The office's side of the load.
    await ok(send(as.owner, "PATCH", `/v1/loads/${x.load.id}`, { notes: "secret margin" }));
    await drain();
    expect((await office(x.id)).planVersion).toBe(2);
    const seen = await (await send(as.dan, "GET", `/v1/trips/${x.id}`)).text();
    for (const hidden of ["4321", "secret margin", "confirmations"]) expect(seen).not.toContain(hidden);
    await over(x.id);
  });

  it("on a facility reaches the trips still going there, but not its office notes", async () => {
    const site = await place("Yard Nine");
    const x = await trip({
      stops: [
        { facilityId: site, kind: "waypoint" },
        { facilityId: to, kind: "waypoint" },
      ],
    });
    await ok(send(as.owner, "PATCH", `/v1/facilities/${site}`, { notes: "They pay late" }));
    await drain();
    expect(await waiting(as.dan, x.id)).toEqual([]);
    await ok(send(as.owner, "PATCH", `/v1/facilities/${site}`, { driverInstructions: "Enter from 5th" }));
    await drain();
    expect((await only(as.dan, x.id)).changes).toMatchObject([
      { what: "instructions", now: { text: "Enter from 5th" } },
    ]);
    const [note] = await notes(as.dan, x.id);
    expect(note?.body).toBe("New instructions for Yard Nine");
    expect(JSON.stringify(note)).not.toContain("5th");
    await over(x.id);
  });
});

describe("the order things happen in", () => {
  const earlier = (x: { load: Rec }) =>
    ok(
      send(as.owner, "PATCH", `/v1/loads/${x.load.id}`, {
        stops: (x.load.stops as Rec[]).map((s, i) => ({
          id: s.id,
          type: i ? "delivery" : "pickup",
          facilityId: i ? to : from,
          appointmentStart: i ? "2030-01-01T16:00" : "2030-01-01T05:30",
        })),
      }),
    );
  const eta = (h: H, x: { id: string; stops: Rec[] }) =>
    ok(send(h, "PATCH", `/v1/trips/${x.id}/stops/${x.stops[0]?.id}`, { eta: "2030-01-01T12:00:00Z" }));

  it("a driver's own write before the job does not swallow the office's change", async () => {
    const x = await trip();
    await earlier(x);
    await eta(as.dan, x);
    expect((await only(as.dan, x.id)).changes.map((c) => c.what)).toEqual(["appointment"]);
    // Told once, whichever came first.
    expect(await notes(as.dan, x.id)).toMatchObject([{ body: "From DC: now Tue, Jan 1, 5:30 AM" }]);
  });

  it("nor does the tablet's", async () => {
    const x = await trip({ coDriverId: driverId.eve });
    await ok(
      send(as.owner, "PUT", `/v1/trucks/${x.truckId}/roster`, { driverIds: [driverId.dan, driverId.eve] }),
    );
    const { device, secret } = await enrol(t, as.owner, { truckId: x.truckId, name: "Cab" });
    const cab = (await unlock(t.app, device.id, secret)).headers;
    await earlier(x);
    await eta(cab, x);
    expect(await waiting(cab, x.id)).toHaveLength(2);
    expect(await notes(as.dan, x.id)).toHaveLength(1);
    expect(await notes(as.eve, x.id)).toHaveLength(1);
  });

  it("an end confirmed after the trip came back leaves what is new waiting", async () => {
    const x = await trip();
    await undispatch(x.id);
    await edit(x.id, { notes: "New plan" });
    await dispatch(x.id);
    const { items } = await ok<{ items: Waiting[] }>(gotIt(as.dan, x.id, 2));
    expect(items).toMatchObject([{ version: 3, changes: [{ what: "trip_notes" }] }]);
    await edit(x.id, { notes: "Newer plan" });
    expect(await only(as.dan, x.id)).toMatchObject({
      version: 4,
      changes: [{ was: null, now: { text: "Newer plan" } }],
    });
    await ok(gotIt(as.dan, x.id, 4));
    expect(await waiting(as.dan, x.id)).toEqual([]);
    // Being taken off and put back on likewise.
    await edit(x.id, { driverId: driverId.eve });
    await edit(x.id, { driverId: driverId.dan, notes: "Third plan" });
    expect((await ok<{ items: Waiting[] }>(gotIt(as.dan, x.id, 5))).items).toHaveLength(1);
  });

  it("an end is asked about although an old change never was confirmed", async () => {
    const x = await trip();
    await edit(x.id, { notes: "Long ago" });
    await t.db.execute(sql`update trip_plan set at = now() - interval '8 days' where trip_id = ${x.id}`);
    await ok(send(as.dispatcher, "PUT", `/v1/trips/${x.id}/cancellation`, { reason: "weather" }));
    expect(await only(as.dan, x.id)).toMatchObject({ what: "cancelled" });
  });

  it("a driver put on it half way hears of the next stop", async () => {
    const x = await trip();
    const at = `/v1/trips/${x.id}/stops/${x.stops[0]?.id}`;
    await ok(
      send(as.dispatcher, "PATCH", at, {
        actualArrival: new Date(Date.now() - 7_200_000).toISOString(),
        actualDeparture: new Date(Date.now() - 3_600_000).toISOString(),
      }),
    );
    await edit(x.id, { driverId: driverId.eve });
    expect((await notes(as.eve, x.id, "trip.dispatched"))[0]?.body).toBe("First stop: To DC");
    await ok(send(as.dispatcher, "PATCH", `/v1/trips/${x.id}/stops/${x.stops[1]?.id}`, { skipped: true }));
  });

  it("the office's confirmation takes the fleet lock before the driver's row", async () => {
    const x = await trip();
    await edit(x.id, { notes: "Hm" });
    let sent: Promise<Response> | undefined;
    await t.db.transaction(async (tx) => {
      await lockFleet(tx);
      sent = Promise.resolve(
        send(as.dispatcher, "PUT", `/v1/trips/${x.id}/confirmations/${driverId.dan}`, { version: 2 }),
      );
      await new Promise((r) => setTimeout(r, 300));
      await tx.execute(sql`set local lock_timeout = '2s'`);
      await tx.execute(sql`select 1 from trip_plan_driver where trip_id = ${x.id} for update`);
    });
    expect((await sent)?.status).toBe(200);
  });
});

it("a token that may not read trips confirms and is shown nothing", async () => {
  const x = await trip();
  await edit(x.id, { notes: "Hidden" });
  await edit(x.id, { notes: "Hidden too" });
  const narrow = (await accessTokenFor(t, "tc-dan", ["stops:write:self"])).headers;
  expect(await status(send(narrow, "GET", "/v1/me/trip-changes"))).toBe(403);
  expect((await ok<{ items: Waiting[] }>(gotIt(narrow, x.id, 2))).items).toEqual([]);
  expect(await waiting(as.dan, x.id)).toHaveLength(1);
});

it("one trip that fails is tried again and holds up no other", async () => {
  const x = await trip();
  const y = await trip({ driverId: driverId.eve });
  const site = { facilityId: from };
  await ok(send(as.owner, "PATCH", `/v1/facilities/${from}`, { driverInstructions: "Ring twice" }));
  await t.db.execute(sql`delete from job where kind = 'trip.plan'`);
  const bad = sql.raw(`'${x.id}'`);
  await t.db.execute(
    sql`alter table trip_plan add constraint tc_fail check (trip_id <> ${bad} or version < 2) not valid`,
  );
  await expect(planTrips(t.db, site)).rejects.toBeInstanceOf(RetryableJobError);
  expect(await waiting(as.eve, y.id)).toHaveLength(1);
  expect(await waiting(as.dan, x.id)).toEqual([]);
  await t.db.execute(sql`alter table trip_plan drop constraint tc_fail`);
  await planTrips(t.db, site);
  expect(await waiting(as.dan, x.id)).toHaveLength(1);
});

describe("a trip under way since before the upgrade", () => {
  it("is asked of the first change made to the trip itself", async () => {
    const x = await trip();
    await t.db.delete(tripPlanDriver).where(eq(tripPlanDriver.tripId, x.id));
    await t.db.delete(tripPlan).where(eq(tripPlan.tripId, x.id));
    expect(await office(x.id)).toMatchObject({ planVersion: null, confirmations: [] });
    await edit(x.id, { notes: "After" });
    expect(await only(as.dan, x.id)).toMatchObject({ version: 2, changes: [{ what: "trip_notes" }] });
    await over(x.id);
  });
});

describe("the office", () => {
  const item = async (h: H, id: string) =>
    (
      await ok<{ items: Array<Record<string, unknown> & { kind: string; subject: { id: string } }> }>(
        send(h, "GET", "/v1/attention?limit=100"),
      )
    ).items.find((i) => i.kind === "trip_unconfirmed" && i.subject.id === id);

  it("sees who has not confirmed after ten minutes, and records one told by phone", async () => {
    const x = await trip();
    await edit(x.id, { notes: "Changed" });
    expect(await item(as.dispatcher, x.id)).toBeUndefined();
    await t.db.execute(sql`update trip_plan set at = at - interval '11 minutes' where trip_id = ${x.id}`);
    expect(await item(as.dispatcher, x.id)).toMatchObject({
      urgency: "today",
      facts: { toConfirm: "changed", minutesWaiting: 11 },
      operations: ["trips.confirmFor"],
    });
    expect(await item(as.dan, x.id)).toBeUndefined();
    const path = `/v1/trips/${x.id}/confirmations/${driverId.dan}`;
    expect(await status(send(as.dan, "PUT", path, { version: 2 }))).toBe(403);
    expect(
      await status(
        send(as.dispatcher, "PUT", `/v1/trips/${x.id}/confirmations/${driverId.eve}`, { version: 2 }),
      ),
    ).toBe(404);
    expect(await status(send(as.dispatcher, "PUT", path, { version: 9 }))).toBe(400);
    const now = await ok<{ confirmations: Confirmation[] }>(send(as.dispatcher, "PUT", path, { version: 2 }));
    expect(now.confirmations).toMatchObject([{ waiting: null, confirmed: { version: 2, via: "office" } }]);
    expect(await item(as.dispatcher, x.id)).toBeUndefined();
    await over(x.id);
  });

  it("is not told of a driver who has no app to answer in", async () => {
    const paper = await ok(send(as.owner, "POST", "/v1/drivers", { name: "Paper" }), 201);
    const x = await trip({ driverId: paper.id });
    await edit(x.id, { notes: "Changed" });
    await t.db.execute(sql`update trip_plan set at = at - interval '11 minutes' where trip_id = ${x.id}`);
    expect(await item(as.dispatcher, x.id)).toBeUndefined();
    expect((await office(x.id)).confirmations).toMatchObject([{ waiting: { what: "changed" } }]);
  });
});
