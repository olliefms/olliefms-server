import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { principal } from "../../src/db/schema/index.js";
import { forgetTunables } from "../../src/tenancy/settings.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const HOUR = 3_600_000;

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Left = { driveMinutes: number; windowMinutes: number; cycleMinutes: number; breakMinutes: number };
type PlanRec = {
  verdict: string;
  notice: string;
  drivers: Array<{ id: string | null; assumedRested: boolean; hoursAtEnd: Left }>;
  after: Array<{ tripId: string; finishAt: string }>;
  startAt: string;
  finishAt: string;
  miles: number;
  drivingMinutes: number;
  leaveBy: string | null;
  splitSleeper: boolean;
  splitSuggestion: {
    verdict: string;
    finishAt: string;
    rests: Array<{ from: string; sleeper: boolean }>;
  } | null;
  stops: Array<{
    tripStopId: string | null;
    name: string | null;
    arriveAt: string;
    departAt: string;
    lateMinutes: number;
    miles: number;
    hoursOnArrival: Left[];
  }>;
  events: Array<{ type: string; from: string; to: string; driver: number | null; stop: number | null }>;
  warnings: Array<{ code: string; message: string }>;
};

let t: TestApp;
let owner: H;
let dispatcher: H;
let billing: H;
let danUser: H;
let eveUser: H;
let dan: Rec;
let eve: Rec;
let customerId: string;
let dallas: string;
let memphis: string;
let nowhere: string;
let n = 0;

const DALLAS = { lat: 32.78, lng: -96.8 };
const MEMPHIS = { lat: 35.15, lng: -90.05 };

beforeAll(async () => {
  t = await testApp();
  for (const [username, role] of [
    ["hs-owner", "owner"],
    ["hs-dispatcher", "dispatcher"],
    ["hs-billing", "billing"],
    ["hs-dan", "driver"],
    ["hs-eve", "driver"],
  ] as const) {
    await createUser(t, { username, password: PASSWORD, roles: [role] });
  }
  owner = (await accessTokenFor(t, "hs-owner")).headers;
  dispatcher = (await accessTokenFor(t, "hs-dispatcher")).headers;
  billing = (await accessTokenFor(t, "hs-billing")).headers;
  await ok(
    send(owner, "POST", "/v1/terminals", { name: "Home", timezone: "America/Chicago", isDefault: true }),
    201,
  );
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Acme" }), 201)).id;
  const place = async (name: string, city: string, state: string, at: object) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city, state },
          timezone: "America/Chicago",
          ...at,
        }),
        201,
      )
    ).id;
  dallas = await place("Dallas DC", "Dallas", "TX", DALLAS);
  memphis = await place("Memphis DC", "Memphis", "TN", MEMPHIS);
  nowhere = await place("Unplaced", "Tulsa", "OK", {});
  const linked = async (name: string, username: string) => {
    const [who] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, username));
    return ok(send(owner, "POST", "/v1/drivers", { name, principalId: who?.id }), 201);
  };
  dan = await linked("Dan", "hs-dan");
  eve = await linked("Eve", "hs-eve");
  danUser = (await accessTokenFor(t, "hs-dan")).headers;
  eveUser = (await accessTokenFor(t, "hs-eve")).headers;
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
const ahead = (hours: number) => ago(-hours);
const FULL = { status: "off_duty", driveMinutes: 660, windowMinutes: 840, cycleMinutes: 4200 };

const freshDriver = async () => {
  n += 1;
  return ok(send(owner, "POST", "/v1/drivers", { name: `Fresh ${n}` }), 201);
};
const enter = (h: H, body: Record<string, unknown>) => send(h, "POST", "/v1/hos/hours", body);
const availableOf = async (h: H, driverId: string) => {
  const page = await ok<{ items: Array<Rec & { driver: Rec; now: Left | null }> }>(
    send(h, "GET", "/v1/hos/available?limit=100"),
  );
  return page.items.find((i) => i.driver.id === driverId);
};
const truckWith = async (driverIds: string[]) => {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `H-${n}` }), 201);
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds }));
  return truck;
};

// Dallas to Memphis, 450 loaded miles unless said otherwise.
async function tripFor(
  driverIds: string[],
  options: {
    pickup?: string;
    delivery?: string;
    from?: string;
    to?: string;
    trip?: Record<string, unknown>;
  } = {},
) {
  const truck = await truckWith(driverIds);
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        {
          type: "pickup",
          facilityId: options.from ?? dallas,
          appointmentStart: options.pickup ?? ahead(2),
        },
        {
          type: "delivery",
          facilityId: options.to ?? memphis,
          appointmentStart: options.delivery ?? ahead(40),
        },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
  const trip = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId: truck.id,
      loadedMiles: 450,
      deadheadMiles: 25,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
      ...options.trip,
    }),
    201,
  );
  return { trip, truck };
}
const planOf = (h: H, id: string, query = "") =>
  ok<PlanRec>(send(h, "GET", `/v1/trips/${id}/hours-plan${query}`));
const codes = (p: PlanRec) => p.warnings.map((w) => w.code);

const SPLIT = { endedAt: ago(4), minutes: 180, drivenMinutes: 120 };

describe("a split entered with the hours", () => {
  it("is kept, shown, and finished by a later rest in the berth", async () => {
    const who = await freshDriver();
    const restingSince = ago(8);
    const used = { status: "sleeper", restingSince, driveMinutes: 180, windowMinutes: 0, cycleMinutes: 3000 };
    const entry = await ok(
      enter(dispatcher, {
        ...used,
        driverId: who.id,
        asOf: ago(8),
        split: { ...SPLIT, endedAt: ago(11), countedInWindow: true },
      }),
      201,
    );
    expect(entry.split).toMatchObject({
      minutes: 180,
      sleeper: false,
      drivenMinutes: 120,
      countedInWindow: true,
    });
    // 8 h in the berth: from the end of the first part, 2 h driven in 3.
    expect(await availableOf(dispatcher, who.id)).toMatchObject({
      now: { driveMinutes: 540, windowMinutes: 660 },
    });
    // Left out, the one before is kept; null says there is none.
    const again = await ok(enter(dispatcher, { ...used, driverId: who.id, asOf: ago(7.9) }), 201);
    expect(again.split).toMatchObject({ endedAt: (entry.split as Rec).endedAt, drivenMinutes: 120 });
    await ok(enter(dispatcher, { ...used, driverId: who.id, asOf: ago(7.9), split: null }), 201);
    expect((await availableOf(dispatcher, who.id))?.now).toMatchObject({
      driveMinutes: 180,
      windowMinutes: 0,
    });
  });

  it("refuses one that can't be", async () => {
    const post = (split: object, extra: object = {}) =>
      enter(danUser, {
        ...FULL,
        status: "on_duty",
        driveMinutes: 500,
        split: { ...SPLIT, ...split },
        ...extra,
      });
    await ok(post({}), 201);
    await refused(post({ minutes: 119 }), 400, "validation");
    await refused(post({ sleeper: true }), 400, "validation");
    await refused(post({ endedAt: ago(49) }), 400, "validation");
    await refused(post({ endedAt: ahead(1) }), 400, "validation");
    await refused(post({ drivenMinutes: 161 }), 400, "validation");
    await refused(post({ endedAt: ago(1) }), 400, "validation");
    await refused(post({}, { status: "off_duty", restingSince: ago(5) }), 400, "validation");
  });
});

describe("planning with a split", () => {
  // Five hours to a dock that opens at hour 8, then nine more.
  const stops = () => [
    { miles: 250, serviceMinutes: 60, appointmentStart: ahead(8) },
    { miles: 450, serviceMinutes: 0, appointmentStart: ahead(8), appointmentEnd: ahead(26) },
  ];
  const planned = (extra: object) =>
    ok<PlanRec>(send(dispatcher, "POST", "/v1/hos/plan", { averageSpeedMph: 50, stops: stops(), ...extra }));
  const hours = { ...FULL, status: "on_duty" };
  const setting = async (...argv: string[]) => {
    expect((await cli(t, ["tenant", "settings", ...argv])).code).toBe(0);
    forgetTunables();
  };

  it("suggests one where full rests are late, and plans it when asked", async () => {
    const whole = await planned({ hours });
    expect(whole).toMatchObject({ verdict: "late", splitSleeper: false });
    expect(whole.splitSuggestion).toMatchObject({ verdict: "on_time" });
    expect(whole.splitSuggestion?.rests.some((r) => r.sleeper)).toBe(true);
    const asked = await planned({ hours, splitSleeper: true });
    expect(asked).toMatchObject({
      verdict: "on_time",
      splitSleeper: true,
      splitSuggestion: null,
      finishAt: expect.any(String),
    });
    expect(asked.events.some((e) => e.type === "split_rest")).toBe(true);
    expect(await planned({ hours, splitSleeper: false })).toMatchObject({
      verdict: "late",
      splitSuggestion: null,
    });
    // Never on the strength of hours nobody entered.
    expect((await planned({})).splitSuggestion).toBeNull();
  });

  it("says what rest must still follow a suggestion", async () => {
    const p = await planned({
      hours,
      stops: [
        { miles: 250, serviceMinutes: 180, appointmentStart: ahead(8) },
        { miles: 250, serviceMinutes: 0, appointmentStart: ahead(16.6) },
      ],
    });
    // The wait at the dock is one part; the other comes after.
    expect(p.splitSuggestion).toMatchObject({
      verdict: "on_time",
      rests: [{ sleeper: false }],
      owes: [{ driver: 0, sleeper: true }],
    });
  });

  it("suggests none when the fleet turns it off", async () => {
    await setting("set", "HOS_SPLIT_SLEEPER", "off");
    try {
      expect((await planned({ hours })).splitSuggestion).toBeNull();
      expect((await planned({ hours, splitSleeper: true })).verdict).toBe("on_time");
    } finally {
      await setting("unset", "HOS_SPLIT_SLEEPER");
    }
  });

  it("plans none in a truck without a berth, and tells dispatch of one that would help", async () => {
    const who = await freshDriver();
    await ok(enter(dispatcher, { ...hours, driverId: who.id }), 201);
    const { trip, truck } = await tripFor([who.id], {
      pickup: ahead(8),
      delivery: ahead(26.5),
      trip: { deadheadMiles: 250, loadedMiles: 400 },
    });
    const p = await planOf(dispatcher, trip.id, "?averageSpeedMph=50");
    expect(p).toMatchObject({ verdict: "late", splitSuggestion: { verdict: "on_time" } });
    expect(await planOf(dispatcher, trip.id, "?averageSpeedMph=50&splitSleeper=true")).toMatchObject({
      verdict: "on_time",
    });
    const day = await ok(send(owner, "PATCH", `/v1/trucks/${truck.id}`, { sleeperBerth: false }));
    expect(day.sleeperBerth).toBe(false);
    expect((await planOf(dispatcher, trip.id)).splitSuggestion).toBeNull();
    const cab = await planOf(dispatcher, trip.id, "?splitSleeper=true");
    expect(cab).toMatchObject({ verdict: "late", splitSleeper: false });
    expect(codes(cab)).toContain("no_sleeper_berth");
    await ok(send(owner, "PATCH", `/v1/trucks/${truck.id}`, { sleeperBerth: null }));
    const sent = await ok<Rec & { warnings: string[] }>(
      send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`),
    );
    expect(sent.warnings.join()).toMatch(/late; splitting the rest in a sleeper berth would make it/);
  });

  it("says what a split still needs when the plan ends in the middle of one", async () => {
    const p = await ok<PlanRec>(
      send(dispatcher, "POST", "/v1/hos/plan", {
        hours: { ...hours, driveMinutes: 400, windowMinutes: 300, split: SPLIT },
        stops: [{ miles: 50, serviceMinutes: 0, appointmentStart: ahead(4) }],
      }),
    );
    expect(p).toMatchObject({ verdict: "on_time", splitSleeper: true });
    expect(p.warnings.find((w) => w.code === "split_unfinished")?.message).toMatch(
      /at least 7 h in the sleeper/,
    );
  });
});

describe("hours told in a check call", () => {
  const told = { status: "on_duty", driveMinutes: 300, windowMinutes: 400, cycleMinutes: 2000 };
  const call = (h: H, tripId: string, body: object) =>
    send(h, "POST", `/v1/trips/${tripId}/check-calls`, { status: "en_route", ...body });
  const under = async (driverIds: string[], trip: object = {}) => {
    const made = await tripFor(driverIds, { trip: { ...trip } });
    await ok(send(dispatcher, "PUT", `/v1/trips/${made.trip.id}/dispatch`));
    return made;
  };

  it("keeps them with the driver's other hours, as of the call", async () => {
    const who = await freshDriver();
    const { trip } = await under([who.id]);
    const at = ago(0.5);
    const made = await ok<Rec & { hours: Rec }>(
      call(dispatcher, trip.id, { recordedAt: at, hours: { ...told, breakMinutes: 200 } }),
      201,
    );
    expect(made).toMatchObject({
      driverId: who.id,
      hours: { driverId: who.id, asOf: at, driveMinutes: 300, breakMinutes: 200, source: "office" },
    });
    expect(await availableOf(dispatcher, who.id)).toMatchObject({ entered: { id: made.hours.id } });
    expect(await ok(send(dispatcher, "GET", `/v1/check-calls/${made.id}`))).toMatchObject({
      hours: { id: made.hours.id },
    });
    const plain = await ok(call(dispatcher, trip.id, {}), 201);
    expect(plain.hours).toBeNull();
  });

  it("takes the calling driver's own, and never a co-driver's", async () => {
    const { trip } = await under([dan.id, eve.id]);
    const made = await ok<Rec & { hours: Rec }>(call(danUser, trip.id, { hours: told }), 201);
    expect(made.hours).toMatchObject({ driverId: dan.id, source: "driver" });
    await refused(call(danUser, trip.id, { driverId: eve.id, hours: told }), 409, "driver-unavailable");
    // The office has to say which of the two.
    await refused(call(dispatcher, trip.id, { hours: told }), 400, "validation");
    // Eve sees the call on her trip, not Dan's hours.
    const seen = await ok(send(eveUser, "GET", `/v1/check-calls/${made.id}`));
    expect(seen).not.toHaveProperty("hours");
  });

  it("takes a device's for the driver seated when the call was made", async () => {
    const who = await freshDriver();
    const { trip, truck } = await under([who.id]);
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    expect(await ok(call(headers, trip.id, { hours: told }), 201)).toMatchObject({
      driverId: who.id,
      hours: { driverId: who.id, source: "device" },
    });
    // The recap the office entered outlives the tablet's four clocks.
    const recapMinutes = [600, 540];
    // Hours entered in a home midnight's first quarter hour keep no recap (H11):
    // early in an hour, they are as of before it began.
    const early = Date.now() % 3_600_000 < 16 * 60_000;
    const asOf = new Date(Date.now() - (early ? 20 * 60_000 : 0)).toISOString();
    const at = { driverId: who.id, ...told, cycleMinutes: 2000, asOf };
    await ok(enter(dispatcher, { ...at, recapMinutes }), 201);
    const kept = await ok(enter(headers, at), 201);
    expect(kept).toMatchObject({ source: "device" });
    expect((kept.recapMinutes as number[]).at(-1)).toBe(540);
    expect((await ok(enter(headers, { ...at, recapMinutes: [] }), 201)).recapMinutes).toEqual([]);
  });

  it("records nothing when the hours are refused, and nothing twice on a retry", async () => {
    const who = await freshDriver();
    const { trip } = await under([who.id]);
    const res = await call(dispatcher, trip.id, { hours: { ...told, recapMinutes: [1440, 1440] } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { detail: string }).detail).toMatch(/^hours\.recapMinutes/);
    await refused(call(dispatcher, trip.id, { recordedAt: ago(24 * 31), hours: told }), 400, "validation");
    const list = () => ok<{ items: Rec[] }>(send(dispatcher, "GET", `/v1/check-calls?tripId=${trip.id}`));
    expect((await list()).items).toEqual([]);
    const key = { "idempotency-key": `told-${who.id}` };
    const path = `/v1/trips/${trip.id}/check-calls`;
    const body = { status: "en_route", hours: told };
    const first = await ok(send(dispatcher, "POST", path, body, key), 201);
    expect(await ok(send(dispatcher, "POST", path, body, key), 201)).toEqual(first);
    const hours = await ok<{ items: Rec[] }>(send(dispatcher, "GET", `/v1/hos/hours?driverId=${who.id}`));
    expect(hours.items).toHaveLength(1);
    await refused(call(billing, trip.id, { hours: told }), 403, "insufficient_scope");
  });
});
