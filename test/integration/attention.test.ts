import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forgetPlans, hoursShortfalls } from "../../src/attention/hours.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import {
  iftaProfile,
  invoice,
  maintenanceDefect,
  position,
  principal,
  settlement,
  settlementLine,
  trip as tripTable,
} from "../../src/db/schema/index.js";
import type { Role } from "../../src/idp/roles.js";
import { stopsOf } from "../../src/trips/store.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// What needs attention (docs/STATE_MACHINES.md section 51): each kind appears
// when its cause does, goes when it is put right, and reaches only those who
// could put it right.

const PASSWORD = "correct horse battery";
const HOUR = 3_600_000;

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Item = {
  key: string;
  kind: string;
  section: string;
  urgency: string;
  dueAt: string | null;
  subject: { type: string; id: string; label: string };
  related: Array<{ type: string; id: string; label: string }>;
  facts: Record<string, unknown>;
  operations: string[];
};

let t: TestApp;
const as: Record<"owner" | "dispatcher" | "billing" | "safety" | "driver" | "other", H> = {} as never;
let customerId: string;
let strictId: string;
let dallas: string;
let memphis: string;
let danId: string;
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
const ago = (hours: number) => ahead(-hours);
const day = (days: number) => new Date(Date.now() + days * 24 * HOUR).toISOString().slice(0, 10);

beforeAll(async () => {
  t = await testApp();
  for (const [who, role] of [
    ["owner", "owner"],
    ["dispatcher", "dispatcher"],
    ["billing", "billing"],
    ["safety", "safety"],
    ["driver", "driver"],
    ["other", "driver"],
  ] as Array<[keyof typeof as, Role]>) {
    await createUser(t, { username: `at-${who}`, password: PASSWORD, roles: [role] });
    as[who] = (await accessTokenFor(t, `at-${who}`)).headers;
  }
  await ok(send(as.owner, "POST", "/v1/terminals", { name: "Home", timezone: "UTC", isDefault: true }), 201);
  customerId = (await ok(send(as.owner, "POST", "/v1/customers", { name: "Acme" }), 201)).id;
  strictId = (
    await ok(send(as.owner, "POST", "/v1/customers", { name: "Strict", requiredDocuments: ["pod"] }), 201)
  ).id;
  const place = async (name: string, lat: number, lng: number) =>
    (
      await ok(
        send(as.owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: name, state: "TX" },
          timezone: "America/Chicago",
          lat,
          lng,
        }),
        201,
      )
    ).id;
  dallas = await place("Dallas", 32.78, -96.8);
  memphis = await place("Memphis", 35.15, -90.05);
  for (const who of ["driver", "other"] as const) {
    const [p] = await t.db
      .select()
      .from(principal)
      .where(eq(principal.username, `at-${who}`));
    const d = await ok(send(as.owner, "POST", "/v1/drivers", { name: `D ${who}`, principalId: p?.id }), 201);
    if (who === "driver") danId = d.id;
    as[who] = (await accessTokenFor(t, `at-${who}`)).headers;
  }
});
afterAll(async () => {
  await t?.stop();
});

const list = async (h: H, query = "") =>
  (await ok<{ items: Item[] }>(send(h, "GET", `/v1/attention?limit=100${query}`))).items;
const about = async (h: H, id: string, query = "") =>
  (await list(h, query)).filter((i) => i.subject.id === id || i.related.some((r) => r.id === id));
const one = async (h: H, id: string, kind: string) => (await about(h, id)).find((i) => i.kind === kind);

const loadFor = (o: { pickup?: string; delivery?: string; customer?: string; rate?: number | null } = {}) =>
  ok(
    send(as.owner, "POST", "/v1/loads", {
      customerId: o.customer ?? customerId,
      stops: [
        { type: "pickup", facilityId: dallas, appointmentStart: o.pickup ?? ahead(6) },
        { type: "delivery", facilityId: memphis, appointmentStart: o.delivery ?? ahead(60) },
      ],
      rateItems: o.rate === null ? [] : [{ type: "linehaul", amount: o.rate ?? 1000 }],
    }),
    201,
  );
async function tripFor(load: Rec, body: Record<string, unknown> = {}) {
  return ok(
    send(as.dispatcher, "POST", "/v1/trips", {
      loadedMiles: 450,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
      ...body,
    }),
    201,
  );
}
const newTruck = async () => {
  n += 1;
  return ok(send(as.owner, "POST", "/v1/trucks", { unitNumber: `AT-${n}` }), 201);
};
const newDriver = async () => {
  n += 1;
  return ok(send(as.owner, "POST", "/v1/drivers", { name: `Fresh ${n}` }), 201);
};
const crewed = async (load: Rec, driverId?: string) => {
  const truck = await newTruck();
  return tripFor(load, { truckId: truck.id, driverId: driverId ?? (await newDriver()).id });
};
const dispatch = (trip: Rec) => ok(send(as.dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
const stop = (trip: Rec, i: number, body: unknown) =>
  ok(send(as.dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${(trip.stops as Rec[])[i]?.id}`, body));
async function delivered(o: Parameters<typeof loadFor>[0] = {}) {
  const load = await loadFor({ pickup: ago(30), delivery: ago(5), ...o });
  const trip = await crewed(load);
  await t.db
    .update(tripTable)
    .set({ createdAt: new Date(ago(40)) })
    .where(eq(tripTable.id, trip.id));
  await dispatch(trip);
  await stop(trip, 0, { actualArrival: ago(30), actualDeparture: ago(29) });
  await stop(trip, 1, { actualArrival: ago(5), actualDeparture: ago(4) });
  return load;
}

describe("trips", () => {
  it("says who a trip near its pickup lacks, until it has them", async () => {
    const load = await loadFor({ pickup: ahead(30) });
    const trip = await tripFor(load);
    const item = await one(as.dispatcher, trip.id, "trip_unassigned");
    expect(item).toMatchObject({
      key: `trip_unassigned:${trip.id}`,
      section: "trips",
      subject: { type: "trip", id: trip.id, label: trip.tripNumber },
      facts: { missing: ["truck", "driver"], stopType: "pickup" },
      operations: ["trips.update", "trips.cancel"],
    });
    expect(item?.facts.appointmentStart).toMatch(/-0[56]:00$/);
    const later = await tripFor(await loadFor({ pickup: ahead(100), delivery: ahead(150) }));
    expect(await about(as.dispatcher, later.id)).toEqual([]);
    const truck = await newTruck();
    await ok(
      send(as.dispatcher, "PATCH", `/v1/trips/${trip.id}`, {
        truckId: truck.id,
        driverId: (await newDriver()).id,
      }),
    );
    expect(await about(as.dispatcher, trip.id)).toEqual([]);
  });

  it("gives one late item a trip, to the driver as well, with only what each may do", async () => {
    const trip = await crewed(await loadFor({ pickup: ago(2), delivery: ago(1) }), danId);
    const planned = await one(as.dispatcher, trip.id, "trip_late");
    expect(planned?.operations).toEqual([
      "trips.dispatch",
      "trips.updateStop",
      "loads.updateStop",
      "trips.update",
    ]);
    await dispatch(trip);
    const items = (await about(as.dispatcher, trip.id)).filter((i) => i.kind === "trip_late");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      urgency: "now",
      facts: { basis: "passed", eta: null, stopType: "pickup" },
      operations: ["checkCalls.create", "trips.updateStop", "loads.updateStop", "trips.update"],
    });
    expect(items[0]?.key).toBe(planned?.key);
    expect(items[0]?.facts.minutesLate).toBeGreaterThanOrEqual(119);
    expect(items[0]?.related.map((r) => r.type)).toEqual(["truck", "driver", "load"]);
    expect(JSON.stringify(items[0])).not.toMatch(/amount|balance/);
    // The driver: their own trip, what they can do about it. Another: nothing.
    const mine = await one(as.driver, trip.id, "trip_late");
    expect(mine?.operations).toEqual(["checkCalls.create", "trips.updateStop"]);
    expect(await list(as.other)).toEqual([]);
    // Billing may read trips but put nothing right.
    expect((await list(as.billing)).filter((i) => i.section === "trips")).toEqual([]);
    await stop(trip, 0, { actualArrival: ago(1), actualDeparture: ago(0.5) });
    const next = await one(as.dispatcher, trip.id, "trip_late");
    expect(next?.key).not.toBe(planned?.key);
    await stop(trip, 1, { actualArrival: ago(0.4), actualDeparture: ago(0.3) });
    expect(await about(as.dispatcher, trip.id)).toEqual([]);
  });

  it("knows an ETA past the appointment, and one that makes it", async () => {
    const trip = await crewed(await loadFor({ pickup: ahead(2) }));
    await dispatch(trip);
    const eta = (at: string) =>
      ok(
        send(as.dispatcher, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route", eta: at }),
        201,
      );
    await eta(ahead(4));
    expect(await one(as.dispatcher, trip.id, "trip_late")).toMatchObject({ facts: { basis: "eta" } });
    await eta(ahead(1.5));
    expect(await one(as.dispatcher, trip.id, "trip_late")).toBeUndefined();
  });

  it("says nothing within a load's grace, and counts from the appointment once past it", async () => {
    const load = await loadFor({ pickup: ago(2) });
    const grace = (arrivalGraceMinutes: number) =>
      ok(send(as.dispatcher, "PATCH", `/v1/loads/${load.id}`, { arrivalGraceMinutes }));
    await grace(180);
    const trip = await crewed(load, danId);
    await dispatch(trip);
    expect(await one(as.dispatcher, trip.id, "trip_late")).toBeUndefined();
    // An ETA past the grace is late, by all of it.
    await stop(trip, 0, { eta: ahead(2) });
    const late = await one(as.dispatcher, trip.id, "trip_late");
    expect(late?.facts.minutesLate).toBeGreaterThanOrEqual(239);
    await stop(trip, 0, { eta: ahead(0.5) });
    expect(await one(as.dispatcher, trip.id, "trip_late")).toBeUndefined();
    // The driver isn't told there is one.
    const [seen] = (await ok(send(as.driver, "GET", `/v1/trips/${trip.id}`))).stops as Rec[];
    expect(seen).toMatchObject({ runningLateMinutes: null, arrivalGrace: null });
    await grace(60);
    expect(await one(as.dispatcher, trip.id, "trip_late")).toMatchObject({ facts: { basis: "passed" } });
    await stop(trip, 0, { actualArrival: ago(0.5), actualDeparture: ago(0.4) });
    await stop(trip, 1, { actualArrival: ago(0.3), actualDeparture: ago(0.2) });
  });

  it("sees from the hours entered that a trip can't make it, only for those who may read hours", async () => {
    const who = await newDriver();
    const trip = await crewed(await loadFor({ pickup: ahead(1), delivery: ahead(14) }), who.id);
    expect(await about(as.dispatcher, trip.id)).toMatchObject([{ kind: "trip_dispatch_due" }]);
    await ok(
      send(as.dispatcher, "POST", "/v1/hos/hours", {
        driverId: who.id,
        status: "off_duty",
        driveMinutes: 120,
        windowMinutes: 300,
        cycleMinutes: 2000,
      }),
      201,
    );
    const item = await one(as.dispatcher, trip.id, "trip_hours_short");
    expect(item).toMatchObject({
      urgency: "today",
      facts: {
        basis: "plan",
        rest: "rest",
        splitHelps: false,
        hoursEstimated: false,
        stopType: "delivery",
      },
      operations: ["trips.update", "hos.hours.create", "loads.updateStop"],
    });
    // It stands in the place of "dispatch it soon", but only for those who get it.
    expect(await one(as.dispatcher, trip.id, "trip_dispatch_due")).toBeUndefined();
    const noHours = await accessTokenFor(t, "at-dispatcher", [
      SCOPE.tripsRead,
      SCOPE.stopsRead,
      SCOPE.tripsWrite,
    ]);
    expect(await about(noHours.headers, trip.id)).toMatchObject([{ kind: "trip_dispatch_due" }]);
    // Fresh hours change the answer at once: the plan kept is not reused.
    await ok(
      send(as.dispatcher, "POST", "/v1/hos/hours", {
        driverId: who.id,
        status: "off_duty",
        driveMinutes: 660,
        windowMinutes: 840,
        cycleMinutes: 4200,
      }),
      201,
    );
    expect(await one(as.dispatcher, trip.id, "trip_hours_short")).toBeUndefined();
    // Many asking at once share one plan, and each gets it.
    forgetPlans();
    await ok(
      send(as.dispatcher, "POST", "/v1/hos/hours", {
        driverId: who.id,
        status: "off_duty",
        driveMinutes: 60,
        windowMinutes: 300,
        cycleMinutes: 2000,
      }),
      201,
    );
    const [plan] = await t.db.select().from(tripTable).where(eq(tripTable.id, trip.id));
    const row = {
      id: trip.id,
      updatedAt: plan?.updatedAt as Date,
      driverIds: [who.id],
      truckId: plan?.truckId ?? null,
      stops: await stopsOf(t.db, [trip.id]),
    };
    const now = new Date();
    const answers = await Promise.all([1, 2, 3].map(() => hoursShortfalls(t.db, [row], now)));
    for (const a of answers) expect(a.get(trip.id)).toMatchObject({ rest: "rest" });
    // One asking with no time to wait goes without, and finds it later.
    forgetPlans();
    expect((await hoursShortfalls(t.db, [row], now, { waitMs: 0 })).size).toBe(0);
    await expect.poll(async () => (await hoursShortfalls(t.db, [row], now, { waitMs: 0 })).size).toBe(1);
  });

  it("lists a trip nobody could make on time, with no hours entered, and none that somebody could", async () => {
    const [reporter] = await t.db.select().from(principal).where(eq(principal.username, "at-owner"));
    const seenAt = (trip: Rec, lat: number, lng: number, o: Partial<typeof position.$inferInsert> = {}) =>
      t.db.insert(position).values({
        truckId: (trip.truck as Rec).id,
        recordedAt: new Date(),
        lat,
        lng,
        source: "device",
        reportedBy: reporter?.id as string,
        ...o,
      });
    // Near Atlanta, 720 miles straight from Dallas: 10.1 hours at best, with a break.
    const trip = await crewed(await loadFor({ pickup: ahead(8), delivery: ahead(40) }), danId);
    await dispatch(trip);
    // Nothing is known of where the truck is, or only from the phone of someone not on the trip.
    expect(await about(as.dispatcher, trip.id)).toEqual([]);
    await seenAt(trip, 33.95, -84.4, { source: "driver", driverId: (await newDriver()).id });
    expect(await about(as.dispatcher, trip.id)).toEqual([]);
    await seenAt(trip, 33.95, -84.4);
    const item = await one(as.dispatcher, trip.id, "trip_late");
    expect(item).toMatchObject({
      key: `trip_late:${(trip.stops as Rec[])[0]?.id}`,
      urgency: "now",
      facts: { basis: "best_case", eta: null, stopType: "pickup" },
      operations: ["checkCalls.create", "trips.update", "loads.updateStop", "trips.updateStop"],
    });
    expect(item?.facts.minutesLate).toBeGreaterThan(110);
    expect(item?.facts.minutesLate).toBeLessThan(140);
    expect(item?.facts.rest).toBeUndefined();
    // The driver sees their own, and nobody else's does.
    expect((await one(as.driver, trip.id, "trip_late"))?.operations).toEqual([
      "checkCalls.create",
      "trips.updateStop",
    ]);
    expect(await list(as.other)).toEqual([]);
    // Merely likely to be late (the same drive, due in 10 hours): not listed.
    const maybe = await crewed(await loadFor({ pickup: ahead(10), delivery: ahead(40) }));
    await seenAt(maybe, 33.95, -84.4);
    expect(await about(as.dispatcher, maybe.id)).toEqual([]);
    // Hours entered take over: what they say is more exact.
    await ok(
      send(as.dispatcher, "POST", "/v1/hos/hours", {
        driverId: danId,
        status: "driving",
        driveMinutes: 660,
        windowMinutes: 840,
        cycleMinutes: 4200,
      }),
      201,
    );
    const byHours = (await about(as.dispatcher, trip.id)).filter((i) => i.section === "trips");
    expect(byHours).toHaveLength(1);
    expect(byHours[0]).toMatchObject({
      facts: { basis: "plan" },
      operations: ["trips.update", "hos.hours.create", "loads.updateStop"],
    });
    await ok(send(as.dispatcher, "DELETE", `/v1/trips/${trip.id}/dispatch`));
    await ok(
      send(as.dispatcher, "PUT", `/v1/trips/${trip.id}/cancellation`, { reason: "no_driver_available" }),
    );
  });

  it("does not call a pickup out of reach that was made with nobody recording it", async () => {
    const [reporter] = await t.db.select().from(principal).where(eq(principal.username, "at-owner"));
    const trip = await crewed(await loadFor({ pickup: ahead(1), delivery: ahead(40) }));
    await dispatch(trip);
    const began = new Date(ago(12));
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: began, crewSince: began })
      .where(eq(tripTable.id, trip.id));
    const seen = (hoursAgo: number, lat: number, lng: number) =>
      t.db.insert(position).values({
        truckId: (trip.truck as Rec).id,
        recordedAt: new Date(ago(hoursAgo)),
        lat,
        lng,
        source: "device",
        reportedBy: reporter?.id as string,
      });
    // Parked near Atlanta since it was dispatched: it can't be in Dallas in an hour.
    for (const h of [11.9, 11, 10]) await seen(h, 33.95, -84.4);
    for (const h of [0.3, 0.2, 0.1]) await seen(h, 33.95, -84.4);
    expect(await one(as.dispatcher, trip.id, "trip_late")).toMatchObject({ facts: { basis: "best_case" } });
    // Had it been in Dallas ten hours ago, it may have loaded there.
    await t.db.delete(position).where(eq(position.truckId, (trip.truck as Rec).id));
    for (const h of [11.9, 11, 10]) await seen(h, 32.9, -96.8);
    for (const h of [0.3, 0.2, 0.1]) await seen(h, 33.95, -84.4);
    expect(await one(as.dispatcher, trip.id, "trip_late")).toBeUndefined();
  });

  it("notices a trip gone quiet, and a truck held", async () => {
    const trip = await crewed(await loadFor({ pickup: ago(9), delivery: ahead(20) }));
    await dispatch(trip);
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: new Date(ago(10)) })
      .where(eq(tripTable.id, trip.id));
    await stop(trip, 0, { actualArrival: ago(9) });
    expect(await one(as.dispatcher, trip.id, "trip_silent")).toBeUndefined();
    const held = await one(as.dispatcher, trip.id, "trip_held");
    expect(held).toMatchObject({ urgency: "now", operations: ["trips.updateStop", "checkCalls.create"] });
    expect(held?.facts.minutesHeld).toBeGreaterThanOrEqual(539);
    expect(Number(held?.facts.minutesHeld) - Number(held?.facts.minutesOver)).toBe(120);
    await stop(trip, 0, { actualDeparture: ago(5) });
    expect(await one(as.dispatcher, trip.id, "trip_held")).toBeUndefined();
    const silent = await one(as.dispatcher, trip.id, "trip_silent");
    expect(silent).toMatchObject({ urgency: "today", facts: { stopType: "delivery" } });
    expect(silent?.facts.minutesSilent).toBeGreaterThanOrEqual(299);
    await ok(send(as.dispatcher, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route" }), 201);
    expect(await one(as.dispatcher, trip.id, "trip_silent")).toBeUndefined();
  });

  it("gives a truck whose tablet reports less often while parked an hour before calling it silent", async () => {
    await ok(send(as.owner, "PATCH", "/v1/settings/fleet", { ATTENTION_SILENT_MINUTES: "30" }));
    const trip = await crewed(await loadFor({ pickup: ago(9), delivery: ahead(20) }));
    await dispatch(trip);
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: new Date(ago(10)) })
      .where(eq(tripTable.id, trip.id));
    await stop(trip, 0, { actualArrival: ago(9) });
    await stop(trip, 0, { actualDeparture: ago(0.75) });
    const silent = () => one(as.dispatcher, trip.id, "trip_silent");
    expect(await silent()).toBeDefined();
    const [row] = await t.db.select().from(tripTable).where(eq(tripTable.id, trip.id));
    const truckId = row?.truckId as string;
    await enrol(t, as.owner, { truckId, name: "Cab tablet" });
    expect(await silent()).toBeUndefined();
    const settings = `/v1/trucks/${truckId}/tablet-settings`;
    await ok(send(as.owner, "PATCH", settings, { locationOffCharger: "normal" }));
    expect(await silent()).toBeDefined();
    await ok(send(as.owner, "PATCH", "/v1/settings/fleet", { ATTENTION_SILENT_MINUTES: null }));
  });

  it("lets a driver alone sleep their ten hours", async () => {
    const who = await newDriver();
    const trip = await crewed(await loadFor({ pickup: ago(9), delivery: ahead(40) }), who.id);
    await dispatch(trip);
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: new Date(ago(10)) })
      .where(eq(tripTable.id, trip.id));
    await stop(trip, 0, { actualArrival: ago(9), actualDeparture: ago(8) });
    const asleep = (hours: number) =>
      ok(
        send(as.dispatcher, "POST", "/v1/hos/hours", {
          driverId: who.id,
          status: "sleeper",
          driveMinutes: 600,
          windowMinutes: 700,
          cycleMinutes: 3000,
          asOf: ago(hours),
        }),
        201,
      );
    expect(await one(as.dispatcher, trip.id, "trip_silent")).toMatchObject({ urgency: "now" });
    await asleep(6);
    expect(await one(as.dispatcher, trip.id, "trip_silent")).toBeUndefined();
  });
});

describe("miles nobody has", () => {
  it("asks for a delivered trip's missing miles until they are entered, or its pay is settled", async () => {
    const load = await delivered();
    const trip = (await ok<{ items: Rec[] }>(send(as.owner, "GET", `/v1/trips?loadId=${load.id}`))).items[0];
    const id = trip?.id as string;
    const without = (loadedMiles: string | null, deliveredAt = new Date(ago(4))) =>
      t.db
        .update(tripTable)
        .set({ loadedMiles, deadheadMiles: null, deliveredAt })
        .where(eq(tripTable.id, id));
    await without(null);
    expect(await one(as.dispatcher, id, "trip_miles_missing")).toMatchObject({
      section: "trips",
      urgency: "soon",
      facts: { missingMiles: ["loaded", "deadhead"] },
      operations: ["trips.update"],
    });
    await without("450");
    expect(await one(as.dispatcher, id, "trip_miles_missing")).toMatchObject({
      facts: { missingMiles: ["deadhead"] },
    });
    // Whoever can't enter them isn't asked.
    expect(await one(as.driver, id, "trip_miles_missing")).toBeUndefined();
    expect(await one(as.billing, id, "trip_miles_missing")).toBeUndefined();
    // Its miles may still be on their way.
    await without("450", new Date(ago(0.5)));
    expect(await one(as.owner, id, "trip_miles_missing")).toBeUndefined();
    // Longer ago than the figures reach.
    await t.db
      .update(tripTable)
      .set({ startedAt: new Date(ago(24 * 200)), dispatchedAt: new Date(ago(24 * 201)) })
      .where(eq(tripTable.id, id));
    await without("450", new Date(ago(24 * 183)));
    expect(await one(as.owner, id, "trip_miles_missing")).toBeUndefined();
    await without("450");
    expect(await one(as.owner, id, "trip_miles_missing")).toBeDefined();
    // Closed, its miles are for whoever corrects pay.
    await ok(send(as.owner, "PUT", `/v1/trips/${id}/completion`));
    expect(await one(as.owner, id, "trip_miles_missing")).toMatchObject({ operations: ["trips.correctPay"] });
    await ok(send(as.owner, "DELETE", `/v1/trips/${id}/completion`));
    // Once an approved statement counts the trip, its miles can't change any more.
    const [who] = await t.db.select().from(principal).where(eq(principal.username, "at-owner"));
    const [row] = await t.db.select().from(tripTable).where(eq(tripTable.id, id));
    const by = who?.id as string;
    const driverId = row?.driverId as string;
    const [paid] = await t.db
      .insert(settlement)
      .values({
        driverId,
        periodStart: day(-7),
        periodEnd: day(0),
        payDate: day(1),
        settlementNumber: "ST-AT-1",
        approvedAt: new Date(),
        approvedBy: by,
        earnings: "1",
        deductions: "0",
        netPay: "1",
        carriedOut: "0",
        createdBy: by,
      })
      .returning();
    const settlementId = paid?.id as string;
    await t.db.insert(settlementLine).values({
      settlementId,
      position: 1,
      kind: "trip_pay",
      driverId,
      occurredOn: day(0),
      description: "Trip",
      amount: "1",
      tripId: id,
    });
    expect(await one(as.owner, id, "trip_miles_missing")).toBeUndefined();
    await t.db.delete(settlement).where(eq(settlement.id, settlementId));
    await ok(send(as.dispatcher, "PATCH", `/v1/trips/${id}`, { deadheadMiles: 12 }));
    expect(await one(as.owner, id, "trip_miles_missing")).toBeUndefined();
  });
});

describe("loads and billing", () => {
  it("shows a load with no trip once its pickup is near", async () => {
    const near = await loadFor({ pickup: ahead(1) });
    const far = await loadFor({ pickup: ahead(80), delivery: ahead(100) });
    const item = await one(as.dispatcher, near.id, "load_uncovered");
    expect(item).toMatchObject({
      section: "loads",
      urgency: "now",
      subject: { type: "load", label: near.loadNumber },
      related: [{ type: "customer", id: customerId, label: "Acme" }],
    });
    expect(item?.operations).toContain("trips.create");
    expect(await about(as.dispatcher, far.id)).toEqual([]);
    const trip = await tripFor(near);
    expect(await one(as.dispatcher, near.id, "load_uncovered")).toBeUndefined();
    await ok(
      send(as.dispatcher, "PUT", `/v1/trips/${trip.id}/cancellation`, { reason: "no_driver_available" }),
    );
    expect(await one(as.dispatcher, near.id, "load_uncovered")).toBeDefined();
  });

  it("asks for papers, then for the invoice, and stops once it is made", async () => {
    const load = await delivered({ customer: strictId });
    expect(await about(as.billing, load.id)).toMatchObject([
      { kind: "load_papers_missing", facts: { missingDocuments: ["pod"] }, operations: ["documents.create"] },
    ]);
    const form = new FormData();
    form.set("metadata", JSON.stringify({ type: "pod", links: [{ kind: "load", id: load.id }] }));
    form.append("page", new Blob([new TextEncoder().encode("%PDF-1.4\n%%EOF")]), "pod.pdf");
    await ok(t.app.request("/v1/documents", { method: "POST", headers: as.dispatcher, body: form }), 201);
    expect(await about(as.billing, load.id)).toMatchObject([
      {
        kind: "load_ready_to_invoice",
        section: "billing",
        facts: { amount: 1000 },
        operations: ["invoices.create"],
      },
    ]);
    // What it says can be done, can.
    await ok(send(as.billing, "POST", "/v1/invoices", { loadId: load.id }), 201);
    expect(await about(as.billing, load.id)).toEqual([]);
  });

  it("asks for the revenue of a load delivered without any", async () => {
    const load = await delivered({ rate: null });
    expect(await about(as.owner, load.id)).toMatchObject([
      { kind: "load_rate_missing", section: "loads", operations: ["loads.update"] },
    ]);
  });

  it("chases an invoice past due, waits while it is promised, and says when it was paid short", async () => {
    const load = await ok(
      send(as.owner, "POST", "/v1/loads", {
        customerId,
        kind: "administrative",
        rateItems: [{ type: "other", description: "Fee", amount: 500 }],
      }),
      201,
    );
    const inv = await ok(send(as.owner, "POST", "/v1/invoices", { loadId: load.id }), 201);
    expect(await about(as.owner, inv.id)).toMatchObject([{ kind: "invoice_unsent" }]);
    await t.db
      .update(invoice)
      .set({ invoicedOn: day(-40), dueOn: day(-10) })
      .where(eq(invoice.id, inv.id));
    const overdue = await one(as.owner, inv.id, "invoice_overdue");
    expect(overdue).toMatchObject({
      urgency: "today",
      facts: { daysLeft: -10, balance: 500, amountPaid: 0, promisedOn: null },
    });
    const note = (body: object) =>
      ok(send(as.owner, "POST", `/v1/invoices/${inv.id}/collection-notes`, { note: "Called", ...body }), 201);
    await note({ promisedOn: day(3) });
    expect(await about(as.owner, inv.id)).toEqual([]);
    await note({});
    await ok(
      send(as.owner, "POST", "/v1/payments", {
        customerId,
        method: "check",
        receivedOn: day(0),
        amount: 400,
        applications: [{ invoiceId: inv.id, amount: 400 }],
      }),
      201,
    );
    expect(await about(as.owner, inv.id)).toMatchObject([
      { kind: "invoice_short_paid", facts: { balance: 100, amountPaid: 400 } },
    ]);
    // A dispatcher may record it paid, but not adjust it, or see the promises.
    const dispatchers = await one(as.dispatcher, inv.id, "invoice_short_paid");
    expect(dispatchers?.operations).toEqual(["invoices.recordPayment"]);
    expect(dispatchers?.facts).not.toHaveProperty("promisedOn");
    expect(await about(as.safety, inv.id)).toEqual([]);
  });
});

describe("expenses", () => {
  const ofExpenses = async (h: H) =>
    (await ok<{ sections: Rec[] }>(send(h, "GET", "/v1/attention/counts"))).sections.find(
      (s) => s.section === "expenses",
    )?.total;
  const review = (id: string, body: unknown) => ok(send(as.owner, "POST", `/v1/expenses/${id}/review`, body));

  it("lists one until it is reviewed, and again once it is sent back, for whoever reviews them", async () => {
    expect(await ofExpenses(as.owner)).toBe(0);
    const made = await ok(
      send(as.driver, "POST", "/v1/expenses", {
        category: "parking",
        amount: 21.5,
        incurredOn: day(0),
        vendor: "Pilot",
        paidBy: "company",
      }),
      201,
    );
    const id = made.id as string;
    expect(await one(as.owner, id, "expense_to_review")).toMatchObject({
      section: "expenses",
      urgency: "today",
      dueAt: made.createdAt,
      subject: { type: "expense", id, label: "Pilot" },
      related: [{ type: "driver", id: danId, label: "D driver" }],
      facts: { category: "parking", vendor: "Pilot", cost: 21.5, incurredOn: day(0) },
      operations: ["expenses.review"],
    });
    expect(await ofExpenses(as.owner)).toBe(1);
    // Whoever doesn't review them has no such section, nor the driver whose it is.
    for (const h of [as.driver, as.safety]) {
      expect(await one(h, id, "expense_to_review")).toBeUndefined();
      expect(await ofExpenses(h)).toBeUndefined();
    }
    await review(id, { decision: "reject", note: "Whose is it?", waiveDocuments: { reason: "Lost" } });
    expect(await one(as.owner, id, "expense_to_review")).toBeUndefined();
    expect(await ofExpenses(as.owner)).toBe(0);
    const again = await ok(send(as.driver, "POST", `/v1/expenses/${id}/resubmit`, { note: "Mine" }));
    expect(await one(as.owner, id, "expense_to_review")).toMatchObject({
      dueAt: (again.resubmission as Rec).resubmittedAt,
    });
    await review(id, { decision: "approve", waiveDocuments: { reason: "Lost" } });
    expect(await ofExpenses(as.owner)).toBe(0);
  });
});

describe("what it offers can be done", () => {
  it("holds back a dispatch while the driver is out, and gives a driver nothing before it", async () => {
    const who = await newDriver();
    const out = await crewed(await loadFor({ pickup: ahead(20) }), who.id);
    await dispatch(out);
    const next = await crewed(await loadFor({ pickup: ago(2) }), who.id);
    expect((await one(as.dispatcher, next.id, "trip_late"))?.operations).not.toContain("trips.dispatch");
    const mine = await crewed(await loadFor({ pickup: ago(2), delivery: ahead(20) }), danId);
    expect((await one(as.dispatcher, mine.id, "trip_late"))?.operations[0]).toBe("trips.dispatch");
    expect(await about(as.driver, mine.id)).toEqual([]);
    await dispatch(mine);
    expect(await one(as.driver, mine.id, "trip_late")).toBeDefined();
  });

  it("lists the leg of a load no trip makes, offers no refused cancellation, and lets a skipped stop be", async () => {
    const load = await loadFor({ pickup: ahead(2), delivery: ahead(30) });
    const [pickup, delivery] = load.stops as Rec[];
    const truck = await newTruck();
    const trip = await tripFor({ ...load, stops: [pickup] } as Rec, {
      truckId: truck.id,
      driverId: (await newDriver()).id,
      loadedMiles: 0,
    });
    const item = await one(as.dispatcher, load.id, "load_uncovered");
    expect(item?.facts).toMatchObject({ loadStopId: delivery?.id, stopType: "delivery" });
    expect(item?.operations).toEqual(["trips.create", "trips.update", "loads.updateStop"]);
    expect(
      (await send(as.dispatcher, "PUT", `/v1/loads/${load.id}/cancellation`, { reason: "weather" })).status,
    ).toBe(409);
    const whole = await loadFor({ pickup: ahead(2) });
    const carrying = await crewed(whole);
    await dispatch(carrying);
    await stop(carrying, 0, { skipped: true });
    expect(await one(as.dispatcher, whole.id, "load_uncovered")).toBeUndefined();
    expect(trip.id).toBeDefined();
  });

  it("asks for the fee of a TONU still at its booked rate", async () => {
    const load = await loadFor();
    await ok(send(as.owner, "PUT", `/v1/loads/${load.id}/cancellation`, { reason: "tonu" }));
    expect(await about(as.owner, load.id)).toMatchObject([{ kind: "load_rate_missing" }]);
    await ok(send(as.owner, "PATCH", `/v1/loads/${load.id}`, { rateItems: [{ type: "tonu", amount: 250 }] }));
    expect(await about(as.owner, load.id)).toMatchObject([
      { kind: "load_ready_to_invoice", facts: { amount: 250 } },
    ]);
  });
});

describe("maintenance and compliance", () => {
  it("lists service that is due, once it is not booked, and open defects", async () => {
    const truck = await newTruck();
    const program = await ok(
      send(as.owner, "POST", "/v1/maintenance/programs", {
        name: "PM",
        appliesTo: "truck",
        services: [{ name: "Oil", category: "oil_change", everyDays: 90 }],
      }),
      201,
    );
    const service = (program.services as Rec[])[0]?.id;
    const last = (on: string) =>
      ok(
        send(as.owner, "POST", `/v1/maintenance/programs/${program.id}/units`, {
          units: [{ unitId: truck.id, startedOn: on }],
        }),
      );
    await last(day(-100));
    const due = await one(as.owner, truck.id, "maintenance_overdue");
    expect(due).toMatchObject({
      key: `maintenance:${truck.id}:${service}`,
      urgency: "now",
      facts: { serviceName: "Oil", daysLeft: -10, maintenanceId: null },
      operations: ["maintenance.create"],
    });
    const booked = await ok(
      send(as.owner, "POST", "/v1/maintenance", {
        truckId: truck.id,
        category: "oil_change",
        description: "Oil",
        serviceId: service,
      }),
      201,
    );
    expect(await one(as.owner, truck.id, "maintenance_overdue")).toMatchObject({
      key: due?.key,
      urgency: "today",
      facts: { maintenanceId: booked.id },
      operations: ["maintenance.complete", "maintenance.update"],
    });
    const [by] = await t.db.select().from(principal).where(eq(principal.username, "at-owner"));
    const [defect] = await t.db
      .insert(maintenanceDefect)
      .values({
        truckId: truck.id,
        category: "brakes",
        description: "Brake",
        unsafe: true,
        reportedBy: by?.id,
      } as never)
      .returning();
    expect(await one(as.owner, truck.id, "defect_open")).toMatchObject({
      urgency: "now",
      subject: { type: "maintenance_defect", id: defect?.id },
      facts: { unsafe: true, description: "Brake" },
    });
    await ok(send(as.owner, "PATCH", `/v1/trucks/${truck.id}`, { archived: true }));
    expect(await about(as.owner, truck.id)).toEqual([]);
  });

  it("lists what has run out and what soon will, under one key", async () => {
    const d = await newDriver();
    const patch = (on: string) =>
      ok(send(as.owner, "PATCH", `/v1/drivers/${d.id}`, { medicalCardExpiresOn: on }));
    await patch(day(200));
    expect(await about(as.safety, d.id)).toEqual([]);
    await patch(day(5));
    const soon = await one(as.safety, d.id, "compliance_expiring");
    expect(soon).toMatchObject({
      key: `compliance:${d.id}:medical_card`,
      urgency: "today",
      facts: { item: "medical_card", daysLeft: 5 },
      operations: ["drivers.update"],
    });
    await patch(day(-1));
    expect(await one(as.safety, d.id, "compliance_expired")).toMatchObject({
      key: soon?.key,
      urgency: "now",
      dueAt: `${day(0)}T00:00:00.000Z`,
    });
  });

  it("asks for every quarter's fuel tax return left unfiled", async () => {
    await ok(send(as.owner, "PUT", "/v1/ifta/profile", { baseJurisdiction: "TX" }));
    await t.db.update(iftaProfile).set({ createdAt: new Date(ago(24 * 200)) });
    const due = (await list(as.owner)).filter((i) => i.kind === "ifta_return_due");
    for (const i of due) expect(i).toMatchObject({ operations: ["ifta.returns.file"], section: "fuel_tax" });
    expect(due.length).toBeGreaterThan(0);
    const quarters = due.map((i) => i.subject.id);
    expect(new Set(quarters).size).toBe(quarters.length);
    for (const q of quarters) expect(q).toMatch(/^\d{4}-Q[1-4]$/);
    expect((await list(as.dispatcher)).some((i) => i.kind === "ifta_return_due")).toBe(false);
  });
});

describe("the list and its counts", () => {
  it("pages in order without gaps, filters, and counts exactly what it lists", async () => {
    const all = await list(as.owner);
    expect(all.length).toBeGreaterThan(5);
    const rank = ["now", "today", "soon"];
    const order = all.map((i) => `${rank.indexOf(i.urgency)} ${i.dueAt ?? "9999"} ${i.key}`);
    expect(order).toEqual([...order].sort());
    expect(new Set(all.map((i) => i.key)).size).toBe(all.length);
    const seen: string[] = [];
    let cursor: string | null = "";
    while (cursor !== null) {
      const next: { items: Item[]; nextCursor: string | null } = await ok(
        send(as.owner, "GET", `/v1/attention?limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`),
      );
      seen.push(...next.items.map((i) => i.key));
      cursor = next.nextCursor;
    }
    expect(seen).toEqual(all.map((i) => i.key));
    for (const h of [as.owner, as.dispatcher, as.billing, as.driver]) {
      const { sections } = await ok<{ sections: Array<Record<string, unknown>> }>(
        send(h, "GET", "/v1/attention/counts"),
      );
      const items = await list(h);
      for (const s of sections) {
        const of = items.filter((i) => i.section === s.section);
        expect(await list(h, `&section=${s.section}`)).toEqual(of);
        expect(s.total).toBe(of.length);
        for (const u of rank) expect(s[u]).toBe(of.filter((i) => i.urgency === u).length);
      }
      expect(sections.reduce((sum, s) => sum + Number(s.total), 0)).toBe(items.length);
    }
    const kinds = await list(as.owner, "&kind=trip_late");
    expect(kinds).toEqual(all.filter((i) => i.kind === "trip_late"));
    expect(kinds.length).toBeGreaterThan(0);
  });

  it("refuses strangers, bad filters and bad cursors", async () => {
    expect((await t.app.request("/v1/attention")).status).toBe(401);
    expect((await send(as.owner, "GET", "/v1/attention?section=nope")).status).toBe(400);
    const cursor = Buffer.from(JSON.stringify({ x: 1 })).toString("base64url");
    expect((await send(as.owner, "GET", `/v1/attention?cursor=${cursor}`)).status).toBe(400);
  });

  it("offers a driver no section but trips", async () => {
    const { sections } = await ok<{ sections: Rec[] }>(send(as.driver, "GET", "/v1/attention/counts"));
    expect(sections.map((s) => s.section)).toEqual(["trips"]);
  });
});

// After everything above, on what it left.
it("opens the list at any page and counts it", async () => {
  await expectPages(t.app, as.owner, "/v1/attention");
  await expectPages(t.app, as.owner, "/v1/attention?section=trips");
});
