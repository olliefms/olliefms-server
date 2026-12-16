import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setRoster, updateTruck } from "../../src/assets/store.js";
import { recordCheckCall } from "../../src/checkCalls/store.js";
import { BUILTIN_ISSUER } from "../../src/core/auth/directory.js";
import type { SignedIn } from "../../src/core/auth/principal.js";
import { inReach, reachOf } from "../../src/core/auth/reach.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import type { Tx } from "../../src/db/client.js";
import { principal } from "../../src/db/schema/index.js";
import { updateDriver } from "../../src/drivers/store.js";
import { FLEET_WRITE_LOCK } from "../../src/fleet/common.js";
import { uuidv7 } from "../../src/ids.js";
import { checkCallWriteReach } from "../../src/policy/checkCalls.js";
import { ownersOfTrip } from "../../src/policy/trips.js";
import { applyGeofenceTimes, type TripRow, updateTrip, updateTripStop } from "../../src/trips/store.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A stop time (ETA, arrival, departure) does not change who is assigned.
// Recording one, refusing one, or letting the geofence write one must not
// take the fleet write lock, and an open transaction that does so must not
// keep seating, equipment, driver, or other trip writes from committing.
// Check calls that post an ETA write that time through the same lock.

const PASSWORD = "placeholder-password";
const WAIT_MS = 4_000;

type H = Record<string, string>;
type Rec = { id: string; stops?: StopRec[]; truck?: { id: string }; [k: string]: unknown };
type StopRec = { id: string };

let t: TestApp;
let owner: H;
let dispatcher: H;
let spareDriverId: string;
let spareTruckId: string;
let victimTripId: string;
let n = 0;

type Live = {
  headers: H;
  driverId: string;
  principalId: string;
  trip: Rec;
  truckId: string;
};

let eta: Live;
let arrival: Live;
let clearing: Live;
let departing: Live;
let device: Live & { deviceHeaders: H };
let calls: Live;
let fence: Live;
let fenceHold: Live;
let strangerStopId: string;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "fl-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "fl-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "fl-owner")).headers;
  dispatcher = (await accessTokenFor(t, "fl-dispatcher")).headers;
  const customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Fleet Lock Paper" }), 201)).id;
  const place = async (name: string, city: string, state: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city, state },
          lat: 32.8,
          lng: -97.3,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  const pickup = await place("Lock Pickup", "Fort Worth", "TX");
  const drop = await place("Lock Delivery", "Dallas", "TX");
  const load = async () =>
    ok(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: [
          { type: "pickup", facilityId: pickup, appointmentStart: "2026-12-04T15:00" },
          { type: "delivery", facilityId: drop, appointmentStart: "2026-12-05T09:00" },
        ],
      }),
      201,
    );
  const principalOf = async (username: string) => {
    const [row] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, username));
    if (!row) throw new Error(`no principal ${username}`);
    return row.id;
  };
  const hired = async (username: string, name: string) => {
    await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
    const driver = await ok(
      send(owner, "POST", "/v1/drivers", { name, principalId: await principalOf(username) }),
      201,
    );
    const headers = (await accessTokenFor(t, username)).headers;
    return { headers, driverId: driver.id, principalId: await principalOf(username) };
  };
  const rig = async (driverId: string) => {
    n += 1;
    const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `FL-${n}` }), 201);
    const trailer = await ok(
      send(owner, "POST", "/v1/trailers", { unitNumber: `FL-TR-${n}`, type: "dry_van" }),
      201,
    );
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driverId] }));
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/trailers`, { trailerIds: [trailer.id] }));
    return truck.id;
  };
  const dispatched = async (who: { headers: H; driverId: string; principalId: string }) => {
    const truckId = await rig(who.driverId);
    const trip = await ok(
      send(dispatcher, "POST", "/v1/trips", {
        truckId,
        stops: ((await load()).stops as StopRec[]).map((s) => ({ loadStopId: s.id })),
      }),
      201,
    );
    const moving = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    return { ...who, trip: moving, truckId };
  };

  eta = await dispatched(await hired("fl-eta", "Eta Driver"));
  arrival = await dispatched(await hired("fl-arrival", "Arrival Driver"));
  clearing = await dispatched(await hired("fl-clear", "Clear Driver"));
  departing = await dispatched(await hired("fl-depart", "Depart Driver"));
  calls = await dispatched(await hired("fl-call", "Call Driver"));
  fence = await dispatched(await hired("fl-fence", "Fence Driver"));
  fenceHold = await dispatched(await hired("fl-fence-hold", "Fence Hold Driver"));
  const seated = await hired("fl-device", "Device Driver");
  const deviceTruck = await rig(seated.driverId);
  const deviceTrip = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId: deviceTruck,
      stops: ((await load()).stops as StopRec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  const enrolled = await enrol(t, owner, { truckId: deviceTruck, name: "Cab tablet" });
  const unlocked = await unlock(t.app, enrolled.device.id, enrolled.secret);
  device = {
    ...seated,
    trip: await ok(send(dispatcher, "PUT", `/v1/trips/${deviceTrip.id}/dispatch`)),
    truckId: deviceTruck,
    deviceHeaders: unlocked.headers,
  };
  await ok(stop(clearing.headers, clearing.trip, { actualArrival: minutesAgo(30) }));
  await ok(stop(departing.headers, departing.trip, { actualArrival: minutesAgo(30) }));

  const spare = await ok(send(owner, "POST", "/v1/drivers", { name: "Spare Driver" }), 201);
  spareDriverId = spare.id;
  const spareTruck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: "FL-SPARE" }), 201);
  spareTruckId = spareTruck.id;
  const victim = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      stops: ((await load()).stops as StopRec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  victimTripId = victim.id;
  strangerStopId = (victim.stops as StopRec[])[0]?.id ?? "";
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

async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return r.status === 204 ? ({} as Rec) : ((await r.json()) as Rec);
}

const stop = (h: H, trip: Rec, body: Record<string, unknown>) =>
  send(h, "PATCH", `/v1/trips/${trip.id}/stops/${trip.stops?.[0]?.id}`, body);

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

const driverActor = (who: Live): SignedIn => ({
  kind: "token",
  principalId: who.principalId,
  label: "user",
  issuer: BUILTIN_ISSUER,
  subject: who.principalId,
  clientId: "placeholder-client",
  displayName: "driver",
  scopes: [SCOPE.stopsWriteSelf, SCOPE.checkCallsWriteSelf],
  driverProfileId: who.driverId,
  expiresAt: new Date(Date.now() + 3_600_000),
});

const stopMay = (actor: SignedIn) => {
  const reach = reachOf(actor, SCOPE.stopsWrite);
  return (row: TripRow) => inReach(reach, ownersOfTrip(row));
};

function officeActor(): SignedIn {
  return {
    kind: "token",
    principalId: eta.principalId,
    label: "user",
    issuer: BUILTIN_ISSUER,
    subject: eta.principalId,
    clientId: "placeholder-client",
    displayName: "office",
    scopes: [SCOPE.driversWrite, SCOPE.assetsWrite, SCOPE.tripsWrite],
    expiresAt: new Date(Date.now() + 3_600_000),
  };
}

// Runs `body` on its own connection and resolves when that transaction has
// done its write and is still open. Fleet work is then expected to commit
// before this transaction ends.
async function duringOpenTransaction<T>(body: (tx: Tx) => Promise<T>, fleet: () => Promise<void>) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const startedP = new Promise<void>((resolve) => {
    started = resolve;
  });
  let opened = false;
  const done = t.db.transaction(async (tx) => {
    try {
      const value = await body(tx);
      opened = true;
      started();
      await gate;
      return value;
    } catch (err) {
      started();
      throw err;
    }
  });
  const settled = done.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await startedP;
  let fleetError: unknown;
  try {
    if (!opened) {
      const result = await settled;
      if (!result.ok) throw result.error;
      throw new Error("the stop-time transaction ended before it could be held open");
    }
    await fleet();
  } catch (err) {
    fleetError = err;
  } finally {
    release();
  }
  const result = await settled;
  if (fleetError) throw fleetError;
  if (!result.ok) throw result.error;
}

// True when `pending` settles before the fleet lock would have to be released
// for a waiter to proceed. The caller still holds that lock.
async function settledWithin<T>(pending: Promise<T>): Promise<{ done: true; value: T } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ done: false }>((resolve) => {
    timer = setTimeout(() => resolve({ done: false }), WAIT_MS);
  });
  const winner = await Promise.race([pending.then((value) => ({ done: true as const, value })), timeout]);
  if (timer) clearTimeout(timer);
  return winner;
}

describe("stop times do not stall fleet writes", () => {
  it("accepts the same stop-time writes when the fleet lock is free", async () => {
    expect((await stop(eta.headers, eta.trip, { eta: minutesAgo(-45) })).status).toBe(200);
    expect((await stop(arrival.headers, arrival.trip, { actualArrival: minutesAgo(20) })).status).toBe(200);
    expect((await stop(clearing.headers, clearing.trip, { actualArrival: minutesAgo(25) })).status).toBe(200);
    expect((await stop(departing.headers, departing.trip, { actualDeparture: minutesAgo(10) })).status).toBe(
      200,
    );
    expect((await stop(device.deviceHeaders, device.trip, { actualArrival: minutesAgo(15) })).status).toBe(
      200,
    );
    const posted = await send(calls.headers, "POST", `/v1/trips/${calls.trip.id}/check-calls`, {
      status: "en_route",
      eta: minutesAgo(-30),
    });
    expect(posted.status, await posted.text()).toBe(201);
    const missing = uuidv7();
    const unreachable = await stop(
      eta.headers,
      { id: victimTripId, stops: [{ id: strangerStopId }] },
      {
        eta: minutesAgo(-20),
      },
    );
    expect(unreachable.status).toBe(404);
    const absent = await send(eta.headers, "PATCH", `/v1/trips/${missing}/stops/${missing}`, {
      eta: minutesAgo(-15),
    });
    expect(absent.status).toBe(404);
    const otherCall = await send(eta.headers, "POST", `/v1/trips/${calls.trip.id}/check-calls`, {
      status: "en_route",
      eta: minutesAgo(-25),
    });
    expect(otherCall.status).toBe(404);
  });

  it("serves driver, device, check-call, and refused stop updates while the fleet lock is held", async () => {
    const client = await t.pool.connect();
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock($1::bigint)", [FLEET_WRITE_LOCK]);
    const missing = uuidv7();
    const cases: Array<{ name: string; run: () => Promise<unknown> }> = [
      { name: "driver eta", run: () => stop(eta.headers, eta.trip, { eta: minutesAgo(-45) }) },
      {
        name: "driver arrival",
        run: () => stop(arrival.headers, arrival.trip, { actualArrival: minutesAgo(20) }),
      },
      {
        name: "driver clears arrival",
        run: () => stop(clearing.headers, clearing.trip, { actualArrival: null }),
      },
      {
        name: "driver departure",
        run: () => stop(departing.headers, departing.trip, { actualDeparture: minutesAgo(10) }),
      },
      {
        name: "device arrival",
        run: () => stop(device.deviceHeaders, device.trip, { actualArrival: minutesAgo(15) }),
      },
      {
        name: "check call eta",
        run: () =>
          send(calls.headers, "POST", `/v1/trips/${calls.trip.id}/check-calls`, {
            status: "en_route",
            eta: minutesAgo(-30),
          }),
      },
      {
        name: "stop update the driver cannot reach",
        run: () =>
          stop(eta.headers, { id: victimTripId, stops: [{ id: strangerStopId }] }, { eta: minutesAgo(-20) }),
      },
      {
        name: "stop update for no such trip",
        run: () =>
          send(eta.headers, "PATCH", `/v1/trips/${missing}/stops/${missing}`, { eta: minutesAgo(-15) }),
      },
      {
        name: "check call the driver cannot reach",
        run: () =>
          send(eta.headers, "POST", `/v1/trips/${calls.trip.id}/check-calls`, {
            status: "en_route",
            eta: minutesAgo(-25),
          }),
      },
      {
        name: "geofence arrival",
        run: () =>
          t.db.transaction((tx) =>
            applyGeofenceTimes(
              tx,
              fence.trip.id,
              fence.trip.stops?.[0]?.id ?? "",
              { arrival: new Date(Date.now() - 60_000) },
              { truckId: fence.truckId, driverId: fence.driverId, coDriverId: null },
              new Date(),
            ),
          ),
      },
    ];
    const runs = cases.map((c) => ({ name: c.name, pending: c.run() }));
    try {
      const results = await Promise.all(
        runs.map(async (c) => ({ name: c.name, ...(await settledWithin(c.pending)) })),
      );
      const blocked = results.filter((result) => !result.done).map((result) => result.name);
      expect(blocked, "these writes waited on the fleet write lock").toEqual([]);
      const statusOf = async (name: string) => {
        const found = results.find((r) => r.name === name);
        if (found?.done !== true) throw new Error(`${name} did not finish`);
        const res = found.value as Response;
        const text = await res.text();
        return { status: res.status, text };
      };
      for (const name of [
        "driver eta",
        "driver arrival",
        "driver clears arrival",
        "driver departure",
        "device arrival",
      ]) {
        const res = await statusOf(name);
        expect(res.status, `${name} ${res.text}`).toBe(200);
      }
      const posted = await statusOf("check call eta");
      expect(posted.status, posted.text).toBe(201);
      for (const name of [
        "stop update the driver cannot reach",
        "stop update for no such trip",
        "check call the driver cannot reach",
      ]) {
        const res = await statusOf(name);
        expect(res.status, `${name} ${res.text}`).toBe(404);
      }
      const fenceWrite = results.find((r) => r.name === "geofence arrival");
      expect(fenceWrite?.done ? fenceWrite.value : undefined).toBe(true);
    } finally {
      await client.query("rollback");
      client.release();
      await Promise.all(runs.map((c) => c.pending.catch(() => undefined)));
    }
  });

  it("lets seating, equipment, driver, and other trip writes commit during an open stop-time update", async () => {
    const actor = driverActor(eta);
    await duringOpenTransaction(async (tx) => {
      const row = await updateTripStop(
        tx,
        actor,
        eta.trip.id,
        eta.trip.stops?.[0]?.id ?? "",
        { eta: minutesAgo(-50) },
        new Date(),
        stopMay(actor),
      );
      expect(row?.id).toBe(eta.trip.id);
    }, fleetWrites);
  });

  it("lets those fleet writes commit during an open check call that posts an ETA", async () => {
    const actor = driverActor(calls);
    const reach = checkCallWriteReach(actor);
    await duringOpenTransaction(async (tx) => {
      const row = await recordCheckCall(
        tx,
        actor,
        calls.trip.id,
        { status: "en_route", eta: minutesAgo(-40) },
        (trip) => inReach(reach, ownersOfTrip(trip)),
      );
      expect(row?.tripId).toBe(calls.trip.id);
    }, fleetWrites);
  });

  it("lets those fleet writes commit during an open geofence time write", async () => {
    await duringOpenTransaction(async (tx) => {
      const wrote = await applyGeofenceTimes(
        tx,
        fenceHold.trip.id,
        fenceHold.trip.stops?.[0]?.id ?? "",
        { arrival: new Date(Date.now() - 120_000) },
        { truckId: fenceHold.truckId, driverId: fenceHold.driverId, coDriverId: null },
        new Date(),
      );
      expect(wrote).toBe(true);
    }, fleetWrites);
  });
});

// What the finding says waits on the same lock: driver seating, an equipment
// change, a driver change, and a write to a different trip. Each acquires the
// fleet write lock and must finish while a stop-time transaction is still open.
async function fleetWrites() {
  const office = officeActor();
  const mark = `fleet-${Date.now()}-${n}`;
  n += 1;
  try {
    await t.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('statement_timeout', ${`${WAIT_MS}ms`}, true)`);
      const driver = await updateDriver(tx, office, spareDriverId, { notes: mark });
      expect(driver?.notes).toBe(mark);
      const truck = await updateTruck(tx, office, spareTruckId, { notes: mark });
      expect(truck?.notes).toBe(mark);
      const seated = truck?.driverIds ?? [];
      const nextCrew = seated.includes(spareDriverId) ? [] : [spareDriverId];
      const roster = await setRoster(tx, office, spareTruckId, nextCrew);
      expect(roster?.id).toBe(spareTruckId);
      const other = await updateTrip(tx, office, victimTripId, { notes: mark });
      expect(other?.notes).toBe(mark);
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : "";
    const detail = `${message} ${cause}`;
    if (detail.includes("statement timeout") || detail.includes("canceling statement")) {
      throw new Error(`a fleet write waited on the stop-time transaction's fleet lock (${detail.trim()})`);
    }
    throw err;
  }
}
