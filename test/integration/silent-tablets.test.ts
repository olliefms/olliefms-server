import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { scanTablets } from "../../src/attention/scan.js";
import { deviceHealth, job, principal, tripStop, trip as tripTable } from "../../src/db/schema/index.js";
import type { Role } from "../../src/idp/roles.js";
import { fanout } from "../../src/notifications/fanout.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A truck's tablet gone quiet (docs/design/silent-tablets.md): who is told,
// when, and that nobody is told twice of one silence.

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
const as: Record<"owner" | "dispatcher" | "billing", H> = {} as never;
let places: string[];
let customerId: string;
let n = 0;

async function ok<T = Rec>(h: H, method: string, path: string, body?: unknown): Promise<T> {
  const r = await t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(r.ok, `${method} ${path}: ${await r.clone().text()}`).toBe(true);
  return (r.status === 204 ? {} : await r.json()) as T;
}
const ago = (hours: number, from = Date.now()) => new Date(from - hours * HOUR);

beforeAll(async () => {
  t = await testApp();
  for (const role of ["owner", "dispatcher", "billing"] as const satisfies Role[]) {
    await createUser(t, { username: `st-${role}`, password: PASSWORD, roles: [role] });
    as[role] = (await accessTokenFor(t, `st-${role}`)).headers;
  }
  await ok(as.owner, "POST", "/v1/terminals", { name: "Home", timezone: "America/Chicago", isDefault: true });
  customerId = (await ok(as.owner, "POST", "/v1/customers", { name: "Acme" })).id;
  places = [];
  for (const [name, lat, lng] of [
    ["Dallas", 32.78, -96.8],
    ["Memphis", 35.15, -90.05],
  ] as const) {
    const made = await ok(as.owner, "POST", "/v1/facilities", {
      name,
      address: { line1: "1 Main St", city: name, state: "TX" },
      timezone: "America/Chicago",
      lat,
      lng,
    });
    places.push(made.id);
  }
});
afterAll(async () => {
  await t?.stop();
});

type Health = { onPower?: boolean | null; batteryPercent?: number; unsent?: number } | null;
async function hear(deviceId: string, at: Date | null, health: Health = { onPower: true }) {
  await t.db.update(principal).set({ lastSeenAt: at }).where(eq(principal.id, deviceId));
  await t.db.delete(deviceHealth).where(eq(deviceHealth.deviceId, deviceId));
  if (health && at) {
    await t.db.insert(deviceHealth).values({ deviceId, appVersion: "0.1.8", reportedAt: at, ...health });
  }
}
async function newTruck() {
  n += 1;
  return ok(as.owner, "POST", "/v1/trucks", { unitNumber: `ST-${n}` });
}
const newTablet = async (truckId: string, name = "Cab tablet") =>
  (await enrol(t, as.owner, { truckId, name })).device.id;

// A trip dispatched and on its way for ten hours, its driver heard from just now.
async function onTheRoad(truckId: string) {
  n += 1;
  const who = await ok(as.owner, "POST", "/v1/drivers", { name: `Driver ${n}` });
  const load = await ok(as.owner, "POST", "/v1/loads", {
    customerId,
    stops: [
      { type: "pickup", facilityId: places[0], appointmentStart: ago(9).toISOString() },
      { type: "delivery", facilityId: places[1], appointmentStart: ago(-40).toISOString() },
    ],
    rateItems: [{ type: "linehaul", amount: 1000 }],
  });
  const trip = await ok(as.dispatcher, "POST", "/v1/trips", {
    loadedMiles: 450,
    truckId,
    driverId: who.id,
    stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
  });
  await ok(as.dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`);
  await t.db
    .update(tripTable)
    .set({ dispatchedAt: ago(20) })
    .where(eq(tripTable.id, trip.id));
  await ok(as.dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${(trip.stops as Rec[])[0]?.id}`, {
    actualArrival: ago(9).toISOString(),
    actualDeparture: ago(8).toISOString(),
  });
  return { trip, driverId: who.id };
}
const word = (tripId: string) =>
  ok(as.dispatcher, "POST", `/v1/trips/${tripId}/check-calls`, { status: "en_route" });
const items = async (h: H, truckId: string) =>
  (await ok<{ items: Item[] }>(h, "GET", "/v1/attention?limit=200&section=trips")).items.filter((i) =>
    i.related.some((r) => r.id === truckId),
  );
const quiet = async (h: H, truckId: string) =>
  (await items(h, truckId)).filter((i) => i.kind === "tablet_silent");

describe("the item", () => {
  it("tells the office of a tablet quiet at work though the driver's phone is not", async () => {
    const truck = await newTruck();
    const id = await newTablet(truck.id);
    const { trip, driverId } = await onTheRoad(truck.id);
    await word(trip.id);
    await hear(id, ago(1), { onPower: true });
    expect(await quiet(as.dispatcher, truck.id)).toEqual([]);

    const seen = ago(5);
    await hear(id, seen, { onPower: true, batteryPercent: 80, unsent: 3 });
    const [item] = await quiet(as.dispatcher, truck.id);
    expect(item).toMatchObject({
      key: `tablet_silent:${id}`,
      section: "trips",
      urgency: "today",
      dueAt: new Date(seen.getTime() + 4 * HOUR).toISOString(),
      subject: { type: "device", id, label: "Cab tablet" },
      related: [
        { type: "truck", id: truck.id, label: truck.unitNumber },
        { type: "trip", id: trip.id, label: trip.tripNumber },
        { type: "driver", id: driverId },
      ],
      facts: {
        tabletSeenAt: seen.toISOString(),
        tabletOnPower: true,
        tabletBatteryPercent: 80,
        tabletUnsent: 3,
      },
      // A dispatcher may not pair tablets, but calls the driver.
      operations: ["checkCalls.create"],
    });
    expect((await quiet(as.owner, truck.id))[0]?.operations).toEqual([
      "checkCalls.create",
      "devices.createPairingCode",
      "devices.revoke",
    ]);
    expect(await quiet(as.billing, truck.id)).toEqual([]);

    // Off its charger it may answer hours apart.
    await hear(id, ago(11), { onPower: false });
    expect(await quiet(as.dispatcher, truck.id)).toEqual([]);
    await hear(id, ago(13), { onPower: false });
    expect(await quiet(as.dispatcher, truck.id)).toHaveLength(1);
    await ok(as.owner, "POST", `/v1/devices/${id}/revoke`);
    expect(await quiet(as.dispatcher, truck.id)).toEqual([]);
  });

  it("gives way to the silent trip, which then says how the tablet was", async () => {
    const truck = await newTruck();
    const id = await newTablet(truck.id);
    const { trip } = await onTheRoad(truck.id);
    await hear(id, ago(6), { onPower: false, batteryPercent: 4 });
    const told = (await items(as.dispatcher, truck.id)).filter((i) => i.kind.endsWith("_silent"));
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      kind: "trip_silent",
      facts: { tabletOnPower: false, tabletBatteryPercent: 4 },
    });
    await hear(id, ago(6), { onPower: true });
    const both = (await items(as.dispatcher, truck.id)).filter((i) => i.kind.endsWith("_silent"));
    expect(both.map((i) => i.kind)).toEqual(["trip_silent"]);
    await word(trip.id);
    const after = (await items(as.dispatcher, truck.id)).filter((i) => i.kind.endsWith("_silent"));
    expect(after.map((i) => i.kind)).toEqual(["tablet_silent"]);
  });

  it("lets a parked truck be, but not a tablet that had power three days ago", async () => {
    const truck = await newTruck();
    const id = await newTablet(truck.id);
    await hear(id, ago(60), { onPower: true });
    expect(await quiet(as.owner, truck.id)).toEqual([]);
    await hear(id, ago(500), { onPower: false });
    expect(await quiet(as.owner, truck.id)).toEqual([]);
    await hear(id, ago(80), { onPower: true });
    expect(await quiet(as.owner, truck.id)).toMatchObject([
      { urgency: "soon", operations: ["devices.createPairingCode", "devices.revoke"] },
    ]);
    // Nothing a dispatcher could do about it.
    expect(await quiet(as.dispatcher, truck.id)).toEqual([]);
  });

  it("goes by the tablet that answers when a truck has two", async () => {
    const truck = await newTruck();
    const [old, current] = [await newTablet(truck.id, "Old"), await newTablet(truck.id, "New")];
    const { trip } = await onTheRoad(truck.id);
    await word(trip.id);
    await hear(old, ago(30), { onPower: false });
    await hear(current, ago(0.1), { onPower: true });
    expect(await quiet(as.owner, truck.id)).toEqual([]);
    await hear(current, ago(6), { onPower: true });
    expect((await quiet(as.owner, truck.id)).map((i) => i.subject.label).sort()).toEqual(["New", "Old"]);
  });
});

describe("the notification", () => {
  const raised = async (deviceId: string) =>
    (await t.db.select().from(job).where(eq(job.kind, "notifications.fanout")))
      .map((j) => j.payload as { type: string; key: string; data: Record<string, unknown> })
      .filter((p) => p.type === "tablet.silent" && p.data.deviceId === deviceId);
  beforeEach(async () => {
    await t.db.execute(sql`delete from tenant_setting where key = 'tablet_scan'`);
  });

  it("goes once for a silence, naming what was last known", async () => {
    const truck = await newTruck();
    const id = await newTablet(truck.id);
    const { trip } = await onTheRoad(truck.id);
    await word(trip.id);
    await hear(id, ago(5), { onPower: true, batteryPercent: 80 });
    const now = Date.now();
    // Nothing at the first look, nor for half an hour after the server was away.
    for (const h of [3, 1, 0.9]) expect(await scanTablets(t.db, ago(h, now))).toBe(0);
    expect(await raised(id)).toEqual([]);
    await scanTablets(t.db, new Date(now));
    await scanTablets(t.db, new Date(now + 60_000));
    const told = await raised(id);
    expect(told[0]?.data).toMatchObject({
      truckNumber: truck.unitNumber,
      tripNumber: trip.tripNumber,
      onPower: true,
      batteryPercent: 80,
      tripSilent: false,
    });
    expect(told[0]?.data.seenAt).toMatch(/-0[56]:00$/);
    expect(new Set(told.map((p) => p.key)).size).toBe(1);

    // Delivered: to those who dispatch and manage tablets, once each.
    for (const h of Object.values(as)) await ok(h, "GET", "/v1/me");
    for (const p of told)
      await fanout(t.db, { config: t.config.notifications }, p as unknown as Parameters<typeof fanout>[2]);
    const mine = async (h: H) =>
      (
        await ok<{ items: Array<{ type: string; title: string; path: string }> }>(
          h,
          "GET",
          "/v1/notifications",
        )
      ).items.filter((x) => x.type === "tablet.silent" && x.path === `/trucks/${truck.id}`);
    for (const h of [as.owner, as.dispatcher]) {
      expect(await mine(h)).toMatchObject([{ title: `No word from truck ${truck.unitNumber}'s tablet` }]);
    }
    expect(await mine(as.billing)).toEqual([]);
  });

  it("goes for a tablet closed before the trip began, however far the trip has got", async () => {
    const truck = await newTruck();
    const id = await newTablet(truck.id);
    // Dispatched twenty hours ago for a pickup nine hours ago: work since thirteen.
    const { trip } = await onTheRoad(truck.id);
    await word(trip.id);
    await hear(id, ago(62), { onPower: true });
    const [item] = await quiet(as.owner, truck.id);
    expect(Math.abs(Date.parse(item?.dueAt ?? "") - ago(9).getTime())).toBeLessThan(60_000);
    await scanTablets(t.db, ago(0.7));
    await scanTablets(t.db);
    expect(await raised(id)).toHaveLength(1);
  });

  it("holds back while nobody can reach the server", async () => {
    const truck = await newTruck();
    const id = await newTablet(truck.id);
    const { trip } = await onTheRoad(truck.id);
    await word(trip.id);
    await hear(id, ago(5), { onPower: true });
    await scanTablets(t.db, ago(-1));
    expect(await scanTablets(t.db, ago(-2))).toBe(0);
    expect(await raised(id)).toEqual([]);
  });

  it("does not go for a truck with no trip, nor for a silence that is old news", async () => {
    const parked = await newTruck();
    const idle = await newTablet(parked.id);
    await hear(idle, ago(73), { onPower: true });
    const truck = await newTruck();
    const id = await newTablet(truck.id);
    const { trip } = await onTheRoad(truck.id);
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: ago(60) })
      .where(eq(tripTable.id, trip.id));
    await t.db
      .update(tripStop)
      .set({ actualArrival: ago(55), actualDeparture: ago(54) })
      .where(eq(tripStop.id, (trip.stops as Rec[])[0]?.id as string));
    await word(trip.id);
    await hear(id, ago(50), { onPower: true });
    expect(await quiet(as.owner, truck.id)).toHaveLength(1);
    await scanTablets(t.db, ago(0.7));
    await scanTablets(t.db);
    expect(await raised(idle)).toEqual([]);
    expect(await raised(id)).toEqual([]);
  });
});
