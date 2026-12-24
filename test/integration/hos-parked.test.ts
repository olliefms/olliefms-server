import { and, eq, lt } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { position, principal, tripStop, trip as tripTable, truckSeat } from "../../src/db/schema/index.js";
import { forgetTracks } from "../../src/hos/track.js";
import { forgetTunables } from "../../src/tenancy/settings.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const HOUR = 3_600_000;
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Entry = { status: string; driveMinutes: number; windowMinutes: number; cycleMinutes: number };
type Item = {
  entered: { asOf: string; restingSince: string | null; status: string; cycleMinutes: number } | null;
  restBroken: boolean;
  driver: { id: string };
  now: { driveMinutes: number; windowMinutes: number; cycleMinutes: number; breakMinutes: number } | null;
  unusable: string | null;
  estimate: {
    seenAt: string;
    rests: Array<{ from: string; to: string }>;
    parked: {
      from: string;
      to: string | null;
      atStop: boolean;
      counted: string;
      ifOffDuty: Entry;
      ifOnDuty: Entry;
    } | null;
  } | null;
};

let t: TestApp;
let owner: H;
let customerId: string;
let dallas: string;
let memphis: string;
let n = 0;
const DALLAS = { lat: 32.78, lng: -96.8 };

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "hp-owner", password: "correct horse battery", roles: ["owner"] });
  owner = (await accessTokenFor(t, "hp-owner")).headers;
  await ok(
    send("POST", "/v1/terminals", { name: "Home", timezone: "America/Chicago", isDefault: true }),
    201,
  );
  customerId = (await ok(send("POST", "/v1/customers", { name: "Acme" }), 201)).id;
  const place = async (name: string, city: string, state: string, at: object) =>
    (
      await ok(
        send("POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city, state },
          timezone: "America/Chicago",
          ...at,
        }),
        201,
      )
    ).id;
  dallas = await place("Dallas DC", "Dallas", "TX", DALLAS);
  memphis = await place("Memphis DC", "Memphis", "TN", { lat: 35.15, lng: -90.05 });
});
afterAll(async () => {
  await t?.stop();
});

const send = (method: string, path: string, body?: unknown) =>
  t.app.request(path, {
    method,
    headers: { ...owner, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
async function ok<T = Rec>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (r.status === 204 ? {} : await r.json()) as T;
}
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

async function seated(count = 1) {
  n += 1;
  const drivers: Rec[] = [];
  for (let i = 0; i < count; i++) {
    drivers.push(await ok(send("POST", "/v1/drivers", { name: `Parked ${n}.${i}` }), 201));
  }
  const truck = await ok(send("POST", "/v1/trucks", { unitNumber: `P-${n}` }), 201);
  await ok(send("PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: drivers.map((d) => d.id) }));
  await t.db
    .update(truckSeat)
    .set({ seatedAt: new Date(ago(9 * 24)) })
    .where(eq(truckSeat.truckId, truck.id));
  return { truck, driver: drivers[0] as Rec, drivers };
}
const enter = (driverId: string, hoursAgo: number, over: object = {}) =>
  ok(
    send("POST", "/v1/hos/hours", {
      driverId,
      asOf: ago(hoursAgo),
      status: "driving",
      driveMinutes: 660,
      windowMinutes: 840,
      cycleMinutes: 3000,
      breakMinutes: 480,
      ...over,
    }),
    201,
  );
type P = { at: number; lat: number; lng: number };
// West at 60 mph from Dallas, a position a minute, ending `endsAgo` hours ago.
const drive = (from: number, endsAgo: number, lng = DALLAS.lng): P[] => {
  const out: P[] = [];
  for (let m = 0; m <= Math.round((from - endsAgo) * 60); m++) {
    out.push({ at: from - m / 60, lat: DALLAS.lat, lng: lng - m / 58 });
  }
  return out;
};
const park = (from: number, to: number, at: { lat: number; lng: number }, every = 5): P[] => {
  const out: P[] = [];
  for (let m = every; m <= Math.round((from - to) * 60); m += every) {
    // GPS never says the same twice.
    out.push({ at: from - m / 60, lat: at.lat + (m % 2) * 0.0003, lng: at.lng - (m % 3) * 0.0002 });
  }
  return out;
};
async function post(truckId: string, points: P[], phoneOf: string | null = null, late = false) {
  const [who] = await t.db.select().from(principal).where(eq(principal.username, "hp-owner"));
  await t.db.insert(position).values(
    points.map((p) => ({
      truckId,
      driverId: phoneOf,
      recordedAt: new Date(ago(p.at)),
      receivedAt: new Date(ago(late ? 0 : p.at)),
      lat: p.lat,
      lng: p.lng,
      source: phoneOf ? ("driver" as const) : ("device" as const),
      reportedBy: who?.id as string,
    })),
  );
}
const available = async (driverId: string) => {
  const page = await ok<{ items: Item[] }>(send("GET", "/v1/hos/available?limit=100"));
  return page.items.find((i) => i.driver.id === driverId) as Item;
};
const near = (a: number | undefined, b: number, by = 4) =>
  expect(Math.abs((a ?? -999) - b)).toBeLessThanOrEqual(by);

describe("hours carried on by where the truck was", () => {
  it("counts a 30-minute break, then a night parked, by themselves", async () => {
    const { truck, driver } = await seated();
    await enter(driver.id, 14);
    const road = drive(14, 11);
    const there = road.at(-1) as P;
    await post(truck.id, [...road, ...park(11, 0, there)]);
    const night = await available(driver.id);
    expect(night.now).toMatchObject({ driveMinutes: 660, windowMinutes: 840, breakMinutes: 480 });
    near(night.now?.cycleMinutes, 3000 - 180);
    expect(night.estimate?.rests).toHaveLength(1);
    expect(night.estimate?.parked).toMatchObject({ to: null, atStop: false, counted: "rest" });

    const other = await seated();
    await enter(other.driver.id, 4);
    const run = drive(4, 0.75);
    await post(other.truck.id, [...run, ...park(0.75, 0, run.at(-1) as P)]);
    const pause = await available(other.driver.id);
    near(pause.now?.driveMinutes, 660 - 195);
    near(pause.now?.windowMinutes, 840 - 240);
    expect(pause.now?.breakMinutes).toBe(480);
    expect(pause.estimate).toMatchObject({ rests: [], parked: { counted: "short" } });
  });

  it("counts a night at a pickup as a rest unasked, and takes a correction as it was offered", async () => {
    const { truck, driver } = await seated();
    const load = await ok(
      send("POST", "/v1/loads", {
        customerId,
        stops: [
          { type: "pickup", facilityId: dallas, appointmentStart: ago(-1) },
          { type: "delivery", facilityId: memphis, appointmentStart: ago(-60) },
        ],
      }),
      201,
    );
    const trip = await ok(
      send("POST", "/v1/trips", {
        truckId: truck.id,
        stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
        loadedMiles: 450,
        deadheadMiles: 0,
      }),
      201,
    );
    await ok(send("PUT", `/v1/trips/${trip.id}/dispatch`));
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: new Date(ago(14)), crewSince: new Date(ago(14)) })
      .where(eq(tripTable.id, trip.id));
    await enter(driver.id, 13);
    const road = drive(13, 12, DALLAS.lng + 60 / 58);
    await post(truck.id, [...road, ...park(12, 0, DALLAS)]);
    // Skipped in the end or not, it was waited at.
    const pickup = (trip.stops as Rec[])[0] as Rec;
    const skipped = (at: Date | null) =>
      t.db.update(tripStop).set({ skippedAt: at }).where(eq(tripStop.id, pickup.id));
    await skipped(new Date());
    expect((await available(driver.id)).estimate?.parked?.atStop).toBe(true);
    await skipped(null);
    const asked = await available(driver.id);
    expect(asked).toMatchObject({
      now: { driveMinutes: 660, windowMinutes: 840 },
      unusable: null,
      estimate: { parked: { atStop: true, counted: "rest" } },
    });
    expect(asked.estimate?.rests).toHaveLength(1);
    const plan = await ok<{ verdict: string; warnings: Array<{ code: string }> }>(
      send("GET", `/v1/trips/${trip.id}/hours-plan`),
    );
    expect(plan.verdict).toBe("on_time");
    expect(plan.warnings.map((w) => w.code)).toContain("rest_estimated");

    await ok(
      send("POST", "/v1/hos/hours", { driverId: driver.id, ...asked.estimate?.parked?.ifOffDuty }),
      201,
    );
    const said = await available(driver.id);
    expect(said).toMatchObject({ unusable: null, now: { driveMinutes: 660, windowMinutes: 840 } });
    near(said.now?.cycleMinutes, 3000 - 60);
    const after = await ok<{ verdict: string; warnings: Array<{ code: string }> }>(
      send("GET", `/v1/trips/${trip.id}/hours-plan`),
    );
    expect(after.verdict).toBe("on_time");

    // Or on duty all night.
    await ok(
      send("POST", "/v1/hos/hours", { driverId: driver.id, ...asked.estimate?.parked?.ifOnDuty }),
      201,
    );
    const worked = await available(driver.id);
    near(worked.now?.windowMinutes, 840 - 13 * 60);
    near(worked.now?.driveMinutes, 660 - 60);
  });

  it("counts a night a tablet sent nothing, once it is heard from in the same place", async () => {
    const { truck, driver } = await seated();
    await enter(driver.id, 14);
    const road = drive(14, 11);
    const there = road.at(-1) as P;
    await post(truck.id, [...road, ...park(11, 10.8, there)]);
    expect(await available(driver.id)).toMatchObject({ now: null, unusable: "too_old" });
    await post(truck.id, [{ ...there, at: 0.02 }]);
    const woke = await available(driver.id);
    expect(woke.now).toMatchObject({ driveMinutes: 660, windowMinutes: 840 });
    expect(woke.estimate?.rests).toHaveLength(1);
  });

  it("sees by the odometer that a truck back in its place had been out, read at once or not", async () => {
    const { truck, driver } = await seated();
    await enter(driver.id, 14);
    const road = drive(14, 13);
    const there = road.at(-1) as P;
    await post(truck.id, [...road, ...park(13, 12.8, there)]);
    const at = (hoursAgo: number, odometerMiles: number) =>
      t.db
        .update(position)
        .set({ odometerMiles: String(odometerMiles) })
        .where(and(eq(position.truckId, truck.id), eq(position.recordedAt, new Date(hoursAgo))));
    const rows = await t.db.select().from(position).where(eq(position.truckId, truck.id));
    const last = rows.map((r) => r.recordedAt.getTime()).sort((a, b) => b - a);
    await at(last[1] as number, 1000);
    // Kept in memory up to the last position, which has no reading of its own.
    await available(driver.id);
    await post(truck.id, [
      { ...there, at: 0.05 },
      { ...there, at: 0.02 },
    ]);
    const all = await t.db.select().from(position).where(eq(position.truckId, truck.id));
    await at(Math.max(...all.map((r) => r.recordedAt.getTime())), 1500);
    for (let i = 0; i < 2; i++) {
      expect(await available(driver.id)).toMatchObject({ now: null, unusable: "too_old" });
      forgetTracks();
    }
  });

  it("plans on a rest nobody confirmed, and says it is an estimate", async () => {
    const { truck, driver } = await seated();
    await enter(driver.id, 14);
    const road = drive(14, 11);
    await post(truck.id, [...road, ...park(11, 0, road.at(-1) as P)]);
    const plan = async () =>
      ok<{ verdict: string; warnings: Array<{ code: string; message: string }> }>(
        send("POST", "/v1/hos/plan", {
          driverId: driver.id,
          stops: [{ miles: 100, appointmentStart: ago(-20) }],
        }),
      );
    const guessed = await plan();
    expect(guessed.verdict).toBe("on_time");
    expect(guessed.warnings.map((w) => w.code)).toContain("rest_estimated");
    const { estimate } = await available(driver.id);
    await ok(send("POST", "/v1/hos/hours", { driverId: driver.id, ...estimate?.parked?.ifOffDuty }), 201);
    expect(await plan()).toMatchObject({ verdict: "on_time", warnings: [] });
  });

  it("does not let one answer make a sure plan of an earlier guess", async () => {
    const { truck, driver } = await seated();
    await enter(driver.id, 30);
    const road = drive(30, 27);
    const there = road.at(-1) as P;
    const second = drive(16, 13, there.lng);
    await post(truck.id, [
      ...road,
      ...park(27, 16, there),
      ...second.slice(1),
      ...park(13, 0, second.at(-1) as P),
    ]);
    const { estimate, now } = await available(driver.id);
    expect(estimate?.rests).toHaveLength(2);
    near(now?.windowMinutes, 840);
    // On duty through the night asked about: nothing left, the night before it unsaid.
    expect(estimate?.parked?.ifOnDuty).toMatchObject({ windowMinutes: 0 });
    near(estimate?.parked?.ifOnDuty.driveMinutes, 660 - 360);
  });

  it("keeps a split somebody entered when an answer is posted, giving nothing back early", async () => {
    const { truck, driver } = await seated();
    await enter(driver.id, 2, {
      driveMinutes: 600,
      windowMinutes: 500,
      split: { endedAt: ago(3), minutes: 450, sleeper: true, drivenMinutes: 30, countedInWindow: true },
    });
    const road = drive(2, 1);
    await post(truck.id, [...road, ...park(1, 0, road.at(-1) as P)]);
    const { estimate } = await available(driver.id);
    // What the split may give back is not in it yet.
    near(estimate?.parked?.ifOnDuty.windowMinutes, 500 - 120);
    const posted = await ok<{ split: object | null }>(
      send("POST", "/v1/hos/hours", { driverId: driver.id, ...estimate?.parked?.ifOnDuty }),
      201,
    );
    expect(posted.split).toMatchObject({ minutes: 450 });
  });

  it("reads anew when a position comes late or is taken away", async () => {
    const { truck, driver } = await seated();
    await enter(driver.id, 14);
    const road = drive(14, 11);
    const there = road.at(-1) as P;
    await post(truck.id, [...road, ...park(11, 0, there)]);
    const read = async () => {
      const cached = await available(driver.id);
      expect(await available(driver.id)).toMatchObject({ now: cached.now, unusable: cached.unusable });
      forgetTracks();
      const fresh = await available(driver.id);
      expect(cached.unusable).toBe(fresh.unusable);
      expect(cached.estimate?.rests.map((r) => r.from)).toEqual(fresh.estimate?.rests.map((r) => r.from));
      near(cached.now?.driveMinutes, fresh.now?.driveMinutes as number, 1);
      return available(driver.id);
    };
    expect((await read()).estimate?.rests).toHaveLength(1);
    // Kept while the tablet had no signal: it had been out in the night.
    const out = [6.02, 5.98, 5.95].map((at) => ({ at, lat: there.lat, lng: there.lng - 0.1 }));
    await post(truck.id, out, null, true);
    expect((await read()).estimate?.rests).toHaveLength(0);
    // Pruned from the start of the entry on: the drive is not known any more.
    await t.db
      .delete(position)
      .where(and(eq(position.truckId, truck.id), lt(position.recordedAt, new Date(ago(11.5)))));
    await read();
  });

  it("does not plan on a rest entered when the truck was seen far off after a silence", async () => {
    const { truck, driver } = await seated();
    await enter(driver.id, 12, { status: "off_duty", driveMinutes: 60, windowMinutes: 60 });
    await post(truck.id, [{ at: 12.7, ...DALLAS }, ...drive(0.5, 0, DALLAS.lng - 5)]);
    expect(await available(driver.id)).toMatchObject({ now: null, unusable: "too_old" });
  });

  it("does not count a rest saved again after driving as unbroken", async () => {
    const { truck, driver } = await seated();
    // Off duty for the night, then two hours on the road, and just parked.
    await enter(driver.id, 14, { status: "off_duty", driveMinutes: 120, windowMinutes: 60 });
    const road = drive(3, 1);
    const night = park(14, 3, DALLAS);
    await post(truck.id, [...night, ...road.slice(1), ...park(1, 0, road.at(-1) as P)]);
    const { now, entered } = await available(driver.id);
    near(now?.driveMinutes, 660 - 120, 8);
    // What Cab sends when one number is put right: the start it was given.
    const save = async (over: object = {}) =>
      ok<Rec & { restBroken: boolean }>(
        send("POST", "/v1/hos/hours", {
          driverId: driver.id,
          status: entered?.status,
          restingSince: entered?.restingSince ?? entered?.asOf,
          driveMinutes: now?.driveMinutes,
          windowMinutes: now?.windowMinutes,
          cycleMinutes: 2800,
          ...over,
        }),
        201,
      );
    expect((await save()).restBroken).toBe(true);
    // Kept as sent, but read as a rest begun when it was saved. And saved again, the same.
    for (let i = 0; i < 2; i++) {
      const read = await available(driver.id);
      expect(read).toMatchObject({ restBroken: true, entered: { cycleMinutes: 2800 - i } });
      near(read.now?.driveMinutes, now?.driveMinutes ?? 0, 1);
      near(read.now?.windowMinutes, now?.windowMinutes ?? 0, 1);
      if (!i) expect((await save({ cycleMinutes: 2799 })).restBroken).toBe(true);
    }
    // A driver who says the clocks of a whole rest is believed.
    expect((await save({ driveMinutes: 660, windowMinutes: 840, cycleMinutes: 3000 })).restBroken).toBe(
      false,
    );
    expect((await available(driver.id)).now).toMatchObject({ driveMinutes: 660, windowMinutes: 840 });

    // Never moved: a correction goes on with the rest.
    const still = await seated();
    await enter(still.driver.id, 14, { status: "off_duty", driveMinutes: 120, windowMinutes: 60 });
    await post(still.truck.id, park(14, 0, DALLAS));
    const kept = await ok<{ restBroken: boolean }>(
      send("POST", "/v1/hos/hours", {
        driverId: still.driver.id,
        status: "off_duty",
        restingSince: (await available(still.driver.id)).entered?.asOf,
        driveMinutes: 650,
        windowMinutes: 840,
        cycleMinutes: 2900,
      }),
      201,
    );
    expect(kept.restBroken).toBe(false);
    expect((await available(still.driver.id)).now).toMatchObject({ driveMinutes: 660 });
  });

  it("knows a rest saved again was broken by a stop's times, with two aboard and no positions", async () => {
    const { truck, driver } = await seated(2);
    await enter(driver.id, 12, { status: "off_duty", driveMinutes: 300, windowMinutes: 400 });
    const load = await ok(
      send("POST", "/v1/loads", {
        customerId,
        stops: [
          { type: "pickup", facilityId: dallas, appointmentStart: ago(2) },
          { type: "delivery", facilityId: memphis, appointmentStart: ago(-60) },
        ],
      }),
      201,
    );
    const trip = await ok(
      send("POST", "/v1/trips", {
        truckId: truck.id,
        stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
        loadedMiles: 450,
        deadheadMiles: 0,
      }),
      201,
    );
    await ok(send("PUT", `/v1/trips/${trip.id}/dispatch`));
    await t.db
      .update(tripStop)
      .set({
        actualArrival: new Date(ago(12.2)),
        arrivalSource: "manual",
        actualDeparture: new Date(ago(2)),
        departureSource: "manual",
      })
      .where(eq(tripStop.id, ((trip.stops as Rec[])[0] as Rec).id));
    const before = await available(driver.id);
    expect(before.estimate).toBeNull();
    near(before.now?.driveMinutes, 660 - 120);
    const saved = await ok<{ restBroken: boolean }>(
      send("POST", "/v1/hos/hours", {
        driverId: driver.id,
        status: "off_duty",
        restingSince: before.entered?.asOf,
        driveMinutes: before.now?.driveMinutes,
        windowMinutes: before.now?.windowMinutes,
        cycleMinutes: 2700,
      }),
      201,
    );
    expect(saved.restBroken).toBe(true);
    near((await available(driver.id)).now?.driveMinutes, 660 - 120);
  });

  it("finds out later that a rest saved again was broken, when the positions come late", async () => {
    const { truck, driver } = await seated();
    await enter(driver.id, 14, { status: "off_duty", driveMinutes: 120, windowMinutes: 60 });
    const start = (await available(driver.id)).entered?.asOf;
    const saved = await ok<{ restBroken: boolean }>(
      send("POST", "/v1/hos/hours", {
        driverId: driver.id,
        status: "off_duty",
        restingSince: start,
        driveMinutes: 500,
        windowMinutes: 700,
        cycleMinutes: 2800,
      }),
      201,
    );
    expect(saved.restBroken).toBe(false);
    await post(truck.id, [...park(14, 3, DALLAS), ...drive(3, 1).slice(1)], null, true);
    const read = await available(driver.id);
    expect(read.restBroken).toBe(true);
    near(read.now?.driveMinutes, 500, 1);
  });

  it("says in the needs-attention list that the hours were carried on", async () => {
    const { truck, driver } = await seated();
    const load = await ok(
      send("POST", "/v1/loads", {
        customerId,
        stops: [
          { type: "pickup", facilityId: dallas, appointmentStart: ago(-1) },
          { type: "delivery", facilityId: memphis, appointmentStart: ago(-14) },
        ],
      }),
      201,
    );
    const trip = await ok(
      send("POST", "/v1/trips", {
        truckId: truck.id,
        stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
        loadedMiles: 450,
        deadheadMiles: 0,
      }),
      201,
    );
    await enter(driver.id, 3, { driveMinutes: 300, windowMinutes: 480 });
    const road = drive(3, 2, DALLAS.lng + 60 / 58);
    await post(truck.id, [...road, ...park(2, 0, DALLAS)]);
    const list = await ok<{ items: Array<{ kind: string; subject: Rec; facts: object }> }>(
      send("GET", "/v1/attention?kind=trip_hours_short"),
    );
    expect(list.items.find((i) => i.subject.id === trip.id)?.facts).toMatchObject({
      basis: "plan",
      hoursEstimated: true,
    });
  });

  it("carries a rest entered on once the truck sets off", async () => {
    const { truck, driver } = await seated();
    await enter(driver.id, 13, { status: "off_duty", driveMinutes: 60, windowMinutes: 0 });
    await post(truck.id, [...park(13, 2, DALLAS), ...drive(2, 0).slice(1)]);
    const now = await available(driver.id);
    near(now.now?.driveMinutes, 660 - 120, 8);
    near(now.now?.windowMinutes, 840 - 120, 8);
    expect(now.estimate?.rests).toEqual([]);
  });

  it("believes the truck before the driver's phone, and the phone when there is nothing else", async () => {
    const { truck, driver } = await seated();
    await enter(driver.id, 3);
    const road = drive(3, 2);
    const there = road.at(-1) as P;
    // Parked by the truck's tablet; the driver went to town with the phone.
    await post(truck.id, [...road, ...park(2, 0, there)]);
    await post(truck.id, drive(2, 0, there.lng), driver.id);
    near((await available(driver.id)).now?.driveMinutes, 660 - 60);

    const phoneOnly = await seated();
    await enter(phoneOnly.driver.id, 3);
    await post(phoneOnly.truck.id, [...road, ...park(2, 0, there)], phoneOnly.driver.id);
    near((await available(phoneOnly.driver.id)).now?.driveMinutes, 660 - 60);
  });

  it("leaves two drivers in a truck, and a fleet that turned it off, as they were", async () => {
    const team = await seated(2);
    await enter(team.driver.id, 3);
    const road = drive(3, 2);
    await post(team.truck.id, [...road, ...park(2, 0, road.at(-1) as P)]);
    expect((await available(team.driver.id)).estimate).toBeNull();
    near((await available(team.driver.id)).now?.driveMinutes, 660 - 180);

    const alone = await seated();
    await enter(alone.driver.id, 3);
    await post(alone.truck.id, [...road, ...park(2, 0, road.at(-1) as P)]);
    near((await available(alone.driver.id)).now?.driveMinutes, 660 - 60);
    const setting = async (...args: string[]) => {
      const res = await cli(t, ["tenant", "settings", ...args]);
      expect(res.code, res.stderr).toBe(0);
      forgetTunables();
    };
    await setting("set", "HOS_FROM_POSITIONS", "off");
    try {
      const off = await available(alone.driver.id);
      expect(off.estimate).toBeNull();
      near(off.now?.driveMinutes, 660 - 180);
    } finally {
      await setting("unset", "HOS_FROM_POSITIONS");
    }
  });
});
