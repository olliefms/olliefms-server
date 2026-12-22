import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { facility, job, tripStop, trip as tripTable } from "../../src/db/schema/index.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { geofenceHandler } from "../../src/positions/geofence.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Hours of operation, the appointment rule and drawn geofences on facilities,
// and what loads, trips, dispatch, plans and late notices make of them.

const PASSWORD = "correct horse battery";
const HOUR = 3_600_000;
const EVERY = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const WEEKDAYS = EVERY.slice(0, 5);

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type PlanRec = {
  verdict: string;
  stops: Array<{ name: string | null; arriveAt: string; departAt: string }>;
  events: Array<{ type: string; from: string; to: string }>;
  warnings: Array<{ code: string; message: string }>;
};

let t: TestApp;
let runner: JobRunner;
let owner: H;
let dispatcher: H;
let driver: H;
let customerId: string;
let n = 0;

beforeAll(async () => {
  t = await testApp({ GEOFENCE_DWELL_SECONDS: "120" });
  runner = createJobRunner({ db: t.db, handlers: [geofenceHandler(t.db, t.config.positions)] });
  await createUser(t, { username: "fd-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "fd-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "fd-owner")).headers;
  dispatcher = (await accessTokenFor(t, "fd-dispatcher")).headers;
  await createUser(t, { username: "fd-driver", password: PASSWORD, roles: ["driver"] });
  driver = (await accessTokenFor(t, "fd-driver")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Acme" }), 201)).id;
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
async function invalid(res: Response | Promise<Response>, detail: RegExp) {
  const r = await res;
  const text = await r.text();
  expect(r.status, text).toBe(400);
  expect(text).toMatch(detail);
}

const AT = { lat: 35.1, lng: -90 };
const place = (extra: Record<string, unknown> = {}) => {
  n += 1;
  return ok(
    send(owner, "POST", "/v1/facilities", {
      name: `Site ${n}`,
      address: { line1: "1 Main St", city: "Memphis", state: "TN" },
      timezone: "America/Chicago",
      ...AT,
      ...extra,
    }),
    201,
  );
};
const weekly = (opens: string, closes: string, days = WEEKDAYS, more = {}) => ({
  weekly: [{ days, opens, closes, ...more }],
});
const m = 1 / 111_195;
// A strip 60 m tall and 1 km wide, its middle at AT.
const strip = (at = AT) => [
  { lat: at.lat - 30 * m, lng: at.lng - 0.0055 },
  { lat: at.lat - 30 * m, lng: at.lng + 0.0055 },
  { lat: at.lat + 30 * m, lng: at.lng + 0.0055 },
  { lat: at.lat + 30 * m, lng: at.lng - 0.0055 },
];

// A trip from one facility to another, with its crew seated.
async function tripBetween(stops: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  n += 1;
  const driver = await ok(send(owner, "POST", "/v1/drivers", { name: `D ${n}` }), 201);
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `F-${n}` }), 201);
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driver.id] }));
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops,
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
  const trip = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId: truck.id,
      loadedMiles: 100,
      deadheadMiles: 10,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
      ...extra,
    }),
    201,
  );
  return { trip, truck, load, driver };
}

describe("facility fields", () => {
  it("keeps hours, the appointment rule and a polygon, and names what changed", async () => {
    const f = await place({
      hours: {
        weekly: [
          { days: ["wed", "mon", "mon"], opens: "07:00", closes: "15:30", for: "delivery" },
          { days: ["fri"], opens: "22:00", closes: "06:00" },
        ],
        exceptions: [
          { date: "2027-01-01", windows: [], note: "New Year" },
          { date: "2026-12-25", windows: [] },
        ],
      },
      appointmentRequired: true,
      geofencePolygon: [...strip(), strip()[0]],
    });
    expect(f).toMatchObject({
      hours: {
        weekly: [
          { days: ["mon", "wed"], opens: "07:00", closes: "15:30", for: "delivery" },
          { days: ["fri"], opens: "22:00", closes: "06:00" },
        ],
        exceptions: [
          { date: "2026-12-25", windows: [] },
          { date: "2027-01-01", windows: [], note: "New Year" },
        ],
      },
      appointmentRequired: true,
      geofencePolygon: strip(),
    });
    // The same again changes nothing; the answer reads back as sent.
    const again = await ok(
      send(owner, "PATCH", `/v1/facilities/${f.id}`, { hours: f.hours, geofencePolygon: f.geofencePolygon }),
    );
    expect(again.updatedAt).toBe(f.updatedAt);
    const cleared = await ok(
      send(owner, "PATCH", `/v1/facilities/${f.id}`, {
        hours: null,
        appointmentRequired: null,
        geofencePolygon: null,
      }),
    );
    expect(cleared).toMatchObject({ hours: null, appointmentRequired: null, geofencePolygon: null });
    const [row] = await t.db.select().from(facility).where(eq(facility.id, f.id));
    expect(row?.hours).toBeNull();
  });

  it("refuses hours and polygons that make no sense", async () => {
    const bad = (hours: unknown) => send(owner, "POST", "/v1/facilities", facilityBody({ hours }));
    const facilityBody = (x: object) => ({
      name: "Bad",
      address: { line1: "1 A St", city: "Memphis", state: "TN" },
      ...AT,
      ...x,
    });
    await invalid(bad(weekly("08:00", "08:00")), /00:00 to 24:00/);
    await invalid(bad(weekly("24:00", "08:00")), /23:59/);
    await invalid(bad({ weekly: [] }), /weekly/);
    await invalid(
      bad({ ...weekly("08:00", "09:00"), exceptions: [{ date: "2026-02-30", windows: [] }] }),
      /date/,
    );
    const twice = [
      { date: "2026-12-25", windows: [] },
      { date: "2026-12-25", windows: [] },
    ];
    await invalid(bad({ ...weekly("08:00", "09:00"), exceptions: twice }), /twice/);
    const [a, b, c, d] = strip();
    await invalid(
      send(owner, "POST", "/v1/facilities", facilityBody({ geofencePolygon: [a, c, b, d] })),
      /cross/,
    );
    await invalid(
      send(owner, "POST", "/v1/facilities", facilityBody({ geofencePolygon: strip({ lat: 36, lng: -90 }) })),
      /5 km/,
    );
  });

  it("drops a polygon when the facility moves, but not for a new suite", async () => {
    const f = await place({ geofencePolygon: strip() });
    const path = `/v1/facilities/${f.id}`;
    const address = { line1: "1 Main St", city: "Memphis", state: "TN" };
    const suite = await ok(send(owner, "PATCH", path, { address: { ...address, line2: "Dock 4" }, ...AT }));
    expect(suite.geofencePolygon).toEqual(strip());
    await invalid(send(owner, "PATCH", path, { lat: 36, lng: -90 }), /5 km/);
    const moved = await ok(send(owner, "PATCH", path, { address: { ...address, line1: "9 Far Rd" } }));
    expect(moved).toMatchObject({ geofencePolygon: null, lat: null });
  });
});

describe("booking and dispatch", () => {
  it("flags a booking the facility won't take, and warns at dispatch without refusing", async () => {
    const from = await place({ hours: weekly("07:00", "15:00") });
    const to = await place({ appointmentRequired: true });
    // 2030-01-06 is a Sunday.
    const { trip, load } = await tripBetween([
      { type: "pickup", facilityId: from.id, appointmentStart: "2030-01-06T14:00" },
      { type: "delivery", facilityId: to.id },
    ]);
    expect((load.stops as Rec[]).map((s) => s.facilityIssues)).toEqual([
      ["closed"],
      ["appointment_required"],
    ]);
    expect((trip.stops as Rec[]).map((s) => s.facilityIssues)).toEqual([
      ["closed"],
      ["appointment_required"],
    ]);
    const sent = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    expect(sent.status).toBe("dispatched");
    const warnings = sent.warnings as string[];
    expect(warnings.some((w) => /booked for Sun 2030-01-06 14:00, when it is closed/.test(w))).toBe(true);
    expect(warnings.some((w) => /by appointment only, and none is booked/.test(w))).toBe(true);
  });
});

describe("dates a person typed", () => {
  it("answers at once for a window that ends in 9999, and shows none once cancelled", async () => {
    const at = await place({ hours: weekly("07:00", "15:00"), appointmentRequired: true });
    const started = performance.now();
    const { load, trip } = await tripBetween([
      {
        type: "pickup",
        facilityId: at.id,
        appointmentKind: "fcfs",
        appointmentStart: "2030-01-05T08:00",
        appointmentEnd: "9999-01-04T08:00",
      },
      { type: "delivery", facilityId: at.id },
    ]);
    expect(performance.now() - started).toBeLessThan(5000);
    expect((load.stops as Rec[])[0]?.facilityIssues).toEqual(["appointment_required"]);
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/cancellation`, { reason: "weather" }));
    const gone = await ok(send(owner, "PUT", `/v1/loads/${load.id}/cancellation`, { reason: "weather" }));
    expect((gone.stops as Rec[]).map((s) => s.facilityIssues)).toEqual([[], []]);
  });
});

describe("running late", () => {
  it("tells the office of a few minutes late when the gate closes first", async () => {
    const from = await place();
    const window = {
      type: "delivery",
      appointmentKind: "fcfs",
      appointmentStart: "2030-01-04T08:00",
      appointmentEnd: "2030-01-04T15:30",
    };
    const eta = "2030-01-04T15:35:00-06:00";
    const run = async (to: Rec) => {
      const { trip } = await tripBetween([
        { type: "pickup", facilityId: from.id, appointmentStart: "2030-01-03T08:00" },
        { ...window, facilityId: to.id },
      ]);
      await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
      const stop = (trip.stops as Rec[])[1] as Rec;
      await ok(send(dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${stop.id}`, { eta }));
      const now = await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`));
      const raised = (await t.db.select().from(job).where(eq(job.kind, "notifications.fanout")))
        .map((j) => JSON.stringify(j.payload))
        .filter((p) => p.includes("stop.running_late") && p.includes(stop.id));
      return { stop: (now.stops as Rec[])[1] as Rec, raised };
    };
    const gated = await run(await place({ hours: weekly("08:00", "15:30") }));
    expect(gated.stop).toMatchObject({ runningLateMinutes: 5, etaOpensAt: "2030-01-07T08:00:00-06:00" });
    expect(gated.stop.facilityHours).toEqual({ ...weekly("08:00", "15:30"), exceptions: [] });
    expect(gated.raised).toHaveLength(1);
    expect(gated.raised[0]).toContain("2030-01-07T08:00:00-06:00");
    const open = await run(await place({ hours: weekly("08:00", "20:00") }));
    expect(open.stop).toMatchObject({ runningLateMinutes: 5, etaOpensAt: null });
    expect(open.raised).toHaveLength(0);
    // The hours are the facility's own news, not each trip event's.
    const events = await ok<{ data: Rec[] }>(send(dispatcher, "GET", "/v1/events?limit=200"));
    expect(JSON.stringify(events)).toContain("etaOpensAt");
    expect(JSON.stringify(events)).not.toContain("facilityHours");
  });

  it("says a late stop's news once more when its ETA slips past closing", async () => {
    const from = await place();
    const to = await place({ hours: weekly("08:00", "16:30") });
    const { trip } = await tripBetween([
      { type: "pickup", facilityId: from.id, appointmentStart: "2030-01-03T08:00" },
      { type: "delivery", facilityId: to.id, appointmentStart: "2030-01-04T15:00" },
    ]);
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    const stop = (trip.stops as Rec[])[1] as Rec;
    const raised = async (clock: string) => {
      const eta = `2030-01-04T${clock}:00-06:00`;
      await ok(send(dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${stop.id}`, { eta }));
      return (await t.db.select().from(job).where(eq(job.kind, "notifications.fanout"))).filter((j) => {
        const p = JSON.stringify(j.payload);
        return p.includes("stop.running_late") && p.includes(stop.id);
      }).length;
    };
    expect(await raised("16:15")).toBe(1);
    expect(await raised("16:20")).toBe(1);
    expect(await raised("16:45")).toBe(2);
    // Back and forth over closing is not said each time.
    expect(await raised("16:20")).toBe(2);
    expect(await raised("16:50")).toBe(2);
  });
});

describe("hours of service plans", () => {
  // Open one hour a day, from `inHours` from now, in UTC.
  const opensIn = (inHours: number, long = 1) => {
    const clock = (hoursAhead: number) =>
      new Date(Date.now() + hoursAhead * HOUR).toISOString().slice(11, 16);
    return {
      timezone: "UTC",
      hours: weekly(clock(inHours), clock(inHours + long), EVERY),
    };
  };
  const planOf = (id: string) => ok<PlanRec>(send(dispatcher, "GET", `/v1/trips/${id}/hours-plan`));

  it("waits for a walk-in stop to open, and says so", async () => {
    const from = await place(opensIn(6, 4));
    const to = await place();
    const { trip } = await tripBetween([
      { type: "pickup", facilityId: from.id },
      {
        type: "delivery",
        facilityId: to.id,
        appointmentStart: new Date(Date.now() + 90 * HOUR).toISOString(),
      },
    ]);
    const p = await planOf(trip.id);
    expect(p.events.map((e) => e.type)).toContain("wait");
    expect(p.warnings.map((w) => w.code)).toContain("closed_on_arrival");
    expect(p.verdict).toBe("unknown");
    const served = p.events.find((e) => e.type === "service");
    expect(Math.abs(Date.parse(served?.from as string) - (Date.now() + 6 * HOUR))).toBeLessThan(120_000);
  });

  it("says a late truck must book again where appointments are needed", async () => {
    const from = await place();
    const to = await place({ appointmentRequired: true });
    const { trip } = await tripBetween(
      [
        { type: "pickup", facilityId: from.id, appointmentStart: new Date(Date.now() + HOUR).toISOString() },
        {
          type: "delivery",
          facilityId: to.id,
          appointmentStart: new Date(Date.now() + 3 * HOUR).toISOString(),
        },
      ],
      { loadedMiles: 400 },
    );
    const p = await planOf(trip.id);
    expect(p.verdict).toBe("late");
    expect(p.warnings.map((w) => w.code)).toContain("rebook");
  });

  it("plans stops not booked yet at a facility on file", async () => {
    const to = await place({ ...opensIn(8, 4), name: "Late Dock" });
    const body = { stops: [{ miles: 100, facilityId: to.id, type: "delivery" }] };
    const p = await ok<PlanRec>(send(dispatcher, "POST", "/v1/hos/plan", body));
    expect(p.stops[0]?.name).toBe("Late Dock");
    expect(p.warnings.map((w) => w.code)).toContain("closed_on_arrival");
    expect((await send(driver, "POST", "/v1/hos/plan", body)).status).toBe(403);
    const gone = { stops: [{ miles: 1, facilityId: "00000000-0000-7000-8000-000000000000" }] };
    expect((await send(dispatcher, "POST", "/v1/hos/plan", gone)).status).toBe(409);
  });

  it("does not count a night at a closed gate as the usual time there", async () => {
    const to = await place();
    const pickup = await place({ timezone: "UTC", hours: weekly("08:00", "16:00", EVERY) });
    const day = new Date(Date.now() - 3 * 24 * HOUR).toISOString().slice(0, 10);
    for (let i = 0; i < 3; i++) {
      const { trip } = await tripBetween([
        { type: "pickup", facilityId: pickup.id },
        { type: "delivery", facilityId: to.id },
      ]);
      const stop = (trip.stops as Rec[])[0] as Rec;
      await t.db
        .update(tripStop)
        .set({
          actualArrival: new Date(`${day}T02:00:00Z`),
          actualDeparture: new Date(`${day}T08:45:00Z`),
          arrivalSource: "manual",
          departureSource: "manual",
        })
        .where(eq(tripStop.id, stop.id));
    }
    // One with its arrival typed in the year 226 is no usual time.
    const { trip: typo } = await tripBetween([
      { type: "pickup", facilityId: pickup.id },
      { type: "delivery", facilityId: to.id },
    ]);
    await t.db
      .update(tripStop)
      .set({
        actualArrival: new Date("0226-12-01T09:00:00Z"),
        actualDeparture: new Date(`${day}T12:00:00Z`),
        arrivalSource: "manual",
        departureSource: "manual",
      })
      .where(eq(tripStop.id, ((typo.stops as Rec[])[0] as Rec).id));
    const started = performance.now();
    const p = await ok<PlanRec>(
      send(dispatcher, "POST", "/v1/hos/plan", {
        stops: [{ miles: 1, facilityId: pickup.id, type: "pickup" }],
      }),
    );
    expect(performance.now() - started).toBeLessThan(2000);
    const served = p.events.find((e) => e.type === "service");
    expect(Date.parse(served?.to as string) - Date.parse(served?.from as string)).toBe(0.75 * HOUR);
  });
});

describe("a drawn geofence", () => {
  it("records arrival and departure at a site that has no coordinates", async () => {
    const from = await ok(
      send(owner, "POST", "/v1/facilities", {
        name: "Rail yard",
        address: { line1: "2 Yard Rd", city: "Memphis", state: "TN" },
        timezone: "America/Chicago",
        geofencePolygon: strip(),
      }),
      201,
    );
    expect(from.lat).toBeNull();
    const to = await place();
    const { trip, truck } = await tripBetween([
      { type: "pickup", facilityId: from.id, appointmentStart: "2026-12-01T08:00" },
      { type: "delivery", facilityId: to.id, appointmentStart: "2026-12-02T08:00" },
    ]);
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    const ago = (min: number) => new Date(Date.now() - min * 60_000);
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: ago(120) })
      .where(eq(tripTable.id, trip.id));
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    const point = (min: number, north: number, east = 0) => ({
      recordedAt: ago(min).toISOString(),
      lat: AT.lat + north * m,
      lng: AT.lng + east,
    });
    const positions = [
      // On the road beside it, 90 m from its middle: in any circle, not in the strip.
      point(60, 90),
      point(55, 90),
      point(50, 0, 0.005),
      point(45, 0, -0.005),
      point(20, 200),
      point(15, 900),
    ];
    await ok(send(headers, "POST", "/v1/positions", { positions }));
    while (await runner.runOnce()) {}
    const stop = ((await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`))).stops as Rec[])[0] as Rec;
    expect(stop.arrivalSource).toBe("geofence");
    expect(Date.parse(stop.actualArrival as string)).toBe(
      Math.floor(Date.parse(positions[2]?.recordedAt as string) / 1000) * 1000,
    );
    expect(Date.parse(stop.actualDeparture as string)).toBe(
      Math.floor(Date.parse(positions[4]?.recordedAt as string) / 1000) * 1000,
    );
  });
});
