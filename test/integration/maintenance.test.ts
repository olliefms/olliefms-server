import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  events,
  job,
  maintenanceRecord,
  notification,
  position as positionTable,
  principal,
  terminal,
  truck as truckTable,
} from "../../src/db/schema/index.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { scanMaintenanceDue } from "../../src/maintenance/due.js";
import { fanoutHandler } from "../../src/notifications/fanout.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Maintenance (decisions MA1-MA9): records are work orders on one truck or
// trailer, costs are the expenses that name them, programs say what is due.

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
let pickup: string;
let delivery: string;
let n = 0;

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
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

const DAY_MS = 86_400_000;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const daysAgo = (k: number) => ymd(new Date(Date.now() - k * DAY_MS));

const newTruck = async (extra: Record<string, unknown> = {}) => {
  n += 1;
  return ok(send(owner, "POST", "/v1/trucks", { unitNumber: `MT-${n}`, ...extra }), 201);
};
const newTrailer = async () => {
  n += 1;
  return ok(send(owner, "POST", "/v1/trailers", { unitNumber: `MTR-${n}`, type: "dry_van" }), 201);
};
const open = (h: H, body: Record<string, unknown>) =>
  send(h, "POST", "/v1/maintenance", { category: "repair", description: "Air leak", ...body });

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
  await createUser(t, { username: "mt-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "mt-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "mt-safety", password: PASSWORD, roles: ["safety"] });
  await createUser(t, { username: "mt-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "mt-owner")).headers;
  dispatcher = (await accessTokenFor(t, "mt-dispatcher")).headers;
  safety = (await accessTokenFor(t, "mt-safety")).headers;
  driverUser = (await accessTokenFor(t, "mt-driver")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Maintenance Shipper" }), 201)).id;
  const place = async (name: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "Memphis", state: "TN" },
          lat: 35.1,
          lng: -90,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  pickup = await place("Maintenance pickup");
  delivery = await place("Maintenance delivery");
});
afterAll(async () => {
  await t?.stop();
});

describe("records", () => {
  it("opens a work order on exactly one unit and moves it through its states", async () => {
    const truck = await newTruck();
    await refused(open(owner, {}), 400, "validation");
    const trailer = await newTrailer();
    await refused(open(owner, { truckId: truck.id, trailerId: trailer.id }), 400, "validation");
    await refused(open(owner, { truckId: crypto.randomUUID() }), 422, "link-unavailable");

    const m = await ok(open(owner, { truckId: truck.id, systemCode: "013", scheduledFor: daysAgo(0) }), 201);
    expect(m).toMatchObject({
      truckId: truck.id,
      trailerId: null,
      unitNumber: truck.unitNumber,
      status: "open",
      systemCode: "013",
      outOfService: false,
      costs: { approved: 0, submitted: 0, expenseIds: [] },
    });
    const started = await ok(
      send(owner, "PATCH", `/v1/maintenance/${m.id}`, { startedAt: new Date().toISOString() }),
    );
    expect(started.status).toBe("in_progress");
    const done = await ok(send(owner, "POST", `/v1/maintenance/${m.id}/complete`, { odometer: 120_000 }));
    expect(done).toMatchObject({ status: "completed", odometer: 120_000 });
    expect((done.completed as Rec).on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Completing it again changes nothing.
    const again = await ok(send(owner, "POST", `/v1/maintenance/${m.id}/complete`, {}));
    expect(again.updatedAt).toBe(done.updatedAt);
    await refused(
      send(owner, "PATCH", `/v1/maintenance/${m.id}`, { outOfService: true }),
      409,
      "maintenance-state",
    );
    const reopened = await ok(send(owner, "POST", `/v1/maintenance/${m.id}/reopen`));
    expect(reopened).toMatchObject({ status: "in_progress", completed: null });
    const cancelled = await ok(
      send(owner, "POST", `/v1/maintenance/${m.id}/cancel`, { reason: "Wrong truck" }),
    );
    expect(cancelled).toMatchObject({ status: "cancelled", cancelled: { reason: "Wrong truck" } });

    const types = (
      await t.db.select({ type: events.type }).from(events).where(eq(events.entityId, m.id))
    ).map((e) => e.type);
    expect(types).toEqual([
      "maintenance.created",
      "maintenance.updated",
      "maintenance.completed",
      "maintenance.reopened",
      "maintenance.cancelled",
    ]);

    const list = await ok(send(owner, "GET", `/v1/maintenance?truckId=${truck.id}`));
    expect((list.items as Rec[]).map((r) => r.id)).toEqual([m.id]);
    const openOnes = await ok(send(owner, "GET", `/v1/maintenance?truckId=${truck.id}&open=true`));
    expect(openOnes.items).toEqual([]);
  });

  it("records work already done in one step", async () => {
    const trailer = await newTrailer();
    const m = await ok(
      open(owner, {
        trailerId: trailer.id,
        category: "tires",
        description: "Two steers",
        complete: { completedOn: daysAgo(3) },
      }),
      201,
    );
    expect(m).toMatchObject({ status: "completed", trailerId: trailer.id, completed: { on: daysAgo(3) } });
    await refused(
      open(owner, { trailerId: trailer.id, complete: { completedOn: daysAgo(-2) } }),
      400,
      "validation",
    );
  });

  it("holds the unit out of service until the work is done, unless the office changed it", async () => {
    const truck = await newTruck();
    const m = await ok(open(owner, { truckId: truck.id, outOfService: true }), 201);
    expect(m.outOfService).toBe(true);
    let unit = await ok(send(owner, "GET", `/v1/trucks/${truck.id}`));
    expect(unit).toMatchObject({ outOfService: true, outOfServiceReason: "Maintenance: Air leak" });
    await ok(send(owner, "POST", `/v1/maintenance/${m.id}/complete`, {}));
    unit = await ok(send(owner, "GET", `/v1/trucks/${truck.id}`));
    expect(unit.outOfService).toBe(false);

    // The office puts it back out of service for its own reason: completing
    // the record leaves that alone.
    const m2 = await ok(open(owner, { truckId: truck.id, outOfService: true }), 201);
    await ok(send(owner, "PATCH", `/v1/trucks/${truck.id}`, { outOfService: false }));
    await ok(
      send(owner, "PATCH", `/v1/trucks/${truck.id}`, { outOfService: true, outOfServiceReason: "Accident" }),
    );
    await ok(send(owner, "POST", `/v1/maintenance/${m2.id}/cancel`, { reason: "Not needed" }));
    unit = await ok(send(owner, "GET", `/v1/trucks/${truck.id}`));
    expect(unit).toMatchObject({ outOfService: true, outOfServiceReason: "Accident" });
  });

  it("moves the inspection due date on when an annual inspection is completed", async () => {
    const truck = await newTruck({ inspectionDueOn: daysAgo(-10) });
    await refused(open(owner, { truckId: truck.id, annualInspection: true }), 400, "validation");
    const m = await ok(
      open(owner, {
        truckId: truck.id,
        category: "inspection",
        description: "Annual",
        annualInspection: true,
      }),
      201,
    );
    const on = daysAgo(1);
    await ok(send(owner, "POST", `/v1/maintenance/${m.id}/complete`, { completedOn: on }));
    const unit = await ok(send(owner, "GET", `/v1/trucks/${truck.id}`));
    const next = new Date(`${on}T00:00:00Z`);
    next.setUTCFullYear(next.getUTCFullYear() + 1);
    expect(unit.inspectionDueOn).toBe(ymd(next));

    const other = await ok(open(owner, { truckId: truck.id }), 201);
    await refused(
      send(owner, "POST", `/v1/maintenance/${other.id}/complete`, { nextInspectionDueOn: daysAgo(-300) }),
      400,
      "validation",
    );
  });

  it("is the office's: drivers neither read nor write it, and costs need expenses:read", async () => {
    const truck = await newTruck();
    const r = await send(driverUser, "GET", "/v1/maintenance");
    expect(r.status).toBe(403);
    expect((await open(driverUser, { truckId: truck.id })).status).toBe(403);
    const m = await ok(open(safety, { truckId: truck.id }), 201);
    expect(m.costs).toBeUndefined();
    expect((await send(safety, "GET", "/v1/maintenance/costs?from=2026-01-01&to=2026-12-31")).status).toBe(
      403,
    );
    // Safety holds no maintenance:delete.
    expect((await send(safety, "DELETE", `/v1/maintenance/${m.id}`)).status).toBe(403);
  });
});

describe("costs", () => {
  it("are the expenses that name a record, on its unit", async () => {
    const truck = await newTruck();
    const other = await newTruck();
    const m = await ok(open(owner, { truckId: truck.id, odometer: 100_000 }), 201);
    const spent = (body: Record<string, unknown>) =>
      send(owner, "POST", "/v1/expenses", {
        category: "repair",
        amount: 480,
        paidBy: "company",
        maintenanceId: m.id,
        ...body,
      });
    await refused(spent({ truckId: other.id }), 422, "link-unavailable");
    await refused(spent({ maintenanceId: crypto.randomUUID() }), 422, "link-unavailable");
    const parts = await ok(spent({ incurredOn: daysAgo(2) }), 201);
    expect(parts).toMatchObject({ truckId: truck.id, maintenanceId: m.id });
    await ok(send(owner, "POST", `/v1/expenses/${parts.id}/review`, { decision: "approve" }));
    const labour = await ok(spent({ amount: 250.5, incurredOn: daysAgo(2) }), 201);
    expect(labour.status).toBe("submitted");

    const record = await ok(send(owner, "GET", `/v1/maintenance/${m.id}`));
    expect(record.costs).toEqual({ approved: 480, submitted: 250.5, expenseIds: [parts.id, labour.id] });
    const linked = await ok(send(owner, "GET", `/v1/expenses?maintenanceId=${m.id}`));
    expect((linked.items as Rec[]).length).toBe(2);

    // Moving the expense off the record's truck is refused.
    await refused(
      send(owner, "PATCH", `/v1/expenses/${labour.id}`, { truckId: other.id }),
      422,
      "link-unavailable",
    );

    await ok(
      send(owner, "POST", `/v1/maintenance/${m.id}/complete`, { odometer: 101_000, completedOn: daysAgo(1) }),
    );
    const costs = await ok(
      send(owner, "GET", `/v1/maintenance/costs?from=${daysAgo(30)}&to=${daysAgo(0)}&truckId=${truck.id}`),
    );
    const [g] = costs.groups as Rec[];
    expect(g).toMatchObject({
      key: truck.id,
      unitKind: "truck",
      unitNumber: truck.unitNumber,
      records: 1,
      expenses: 1,
      approved: 480,
      byCategory: { repair: 480 },
    });
    const byCategory = await ok(
      send(owner, "GET", `/v1/maintenance/costs?from=${daysAgo(30)}&to=${daysAgo(0)}&groupBy=category`),
    );
    expect((byCategory.groups as Rec[]).some((x) => x.key === "repair")).toBe(true);
  });

  it("keeps a record any expense or document names: cancel it instead", async () => {
    const truck = await newTruck();
    const m = await ok(open(owner, { truckId: truck.id }), 201);
    const e = await ok(
      send(owner, "POST", "/v1/expenses", {
        category: "repair",
        amount: 10,
        paidBy: "company",
        maintenanceId: m.id,
      }),
      201,
    );
    await refused(send(owner, "DELETE", `/v1/maintenance/${m.id}`), 409, "maintenance-in-use");
    await ok(send(owner, "DELETE", `/v1/expenses/${e.id}`), 204);
    await ok(send(owner, "DELETE", `/v1/maintenance/${m.id}`), 204);
    expect((await send(owner, "GET", `/v1/maintenance/${m.id}`)).status).toBe(404);
  });
});

describe("programs and what is due", () => {
  // A truck in a program of its own, and the readings its due item shows.
  const reader = async () => {
    const truck = await newTruck();
    const p = await ok(
      send(owner, "POST", "/v1/maintenance/programs", {
        name: `PM-D ${n}`,
        appliesTo: "truck",
        services: [{ name: "Wash", category: "other", everyDays: 900 }],
      }),
      201,
    );
    await ok(
      send(owner, "POST", `/v1/maintenance/programs/${p.id}/units`, { units: [{ unitId: truck.id }] }),
    );
    const current = async () => {
      const due = await ok(send(owner, "GET", `/v1/maintenance/due?unit=${truck.id}&state=ok`));
      return (due.items as Rec[])[0]?.current;
    };
    return { truckId: truck.id, current };
  };
  const on = (
    odometer: number | null,
    odometerReadOn: string | null,
    engineHours: number,
    engineHoursReadOn: string,
  ) => ({ odometer, odometerReadOn, engineHours, engineHoursReadOn });

  it("counts each unit from its start until a record completes the service", async () => {
    const truck = await newTruck();
    const p = await ok(
      send(owner, "POST", "/v1/maintenance/programs", {
        name: `PM-A ${n}`,
        appliesTo: "truck",
        services: [
          { name: "Oil", category: "oil_change", everyMiles: 25_000, everyDays: 90 },
          { name: "DOT", category: "inspection", everyDays: 30 },
        ],
      }),
      201,
    );
    await refused(
      send(owner, "POST", "/v1/maintenance/programs", {
        name: p.name,
        appliesTo: "truck",
        services: [{ name: "X", category: "other", everyDays: 1 }],
      }),
      409,
      "name-taken",
    );
    await refused(
      send(owner, "POST", "/v1/maintenance/programs", {
        name: "No interval",
        appliesTo: "truck",
        services: [{ name: "X", category: "other" }],
      }),
      400,
      "validation",
    );
    const [oil, dot] = p.services as Rec[];
    const trailer = await newTrailer();
    await refused(
      send(owner, "POST", `/v1/maintenance/programs/${p.id}/units`, { units: [{ unitId: trailer.id }] }),
      422,
      "link-unavailable",
    );
    const withUnit = await ok(
      send(owner, "POST", `/v1/maintenance/programs/${p.id}/units`, {
        units: [{ unitId: truck.id, startedOn: daysAgo(40), startOdometer: 100_000 }],
      }),
    );
    expect((withUnit.units as Rec[])[0]).toMatchObject({ unitId: truck.id, unitNumber: truck.unitNumber });
    await refused(
      send(owner, "POST", `/v1/maintenance/programs/${p.id}/units`, { units: [{ unitId: truck.id }] }),
      409,
      "maintenance-unit",
    );

    let due = await ok(send(owner, "GET", `/v1/maintenance/due?unit=${truck.id}`));
    const byService = (items: unknown) =>
      Object.fromEntries((items as Rec[]).map((i) => [i.serviceId as string, i]));
    let items = byService(due.items);
    // DOT every 30 days from 40 days ago: overdue. Oil every 90 days: not yet
    // due by days, and no reading yet past the start.
    expect(items[dot?.id as string]).toMatchObject({ state: "overdue", daysLeft: -10, dueOn: daysAgo(10) });
    expect(items[oil?.id as string]).toBeUndefined();

    // A reading 24,500 miles on makes oil due soon by miles.
    await ok(open(owner, { truckId: truck.id, odometer: 124_500, complete: {} }), 201);
    due = await ok(send(owner, "GET", `/v1/maintenance/due?unit=${truck.id}`));
    items = byService(due.items);
    expect(items[oil?.id as string]).toMatchObject({
      state: "due_soon",
      milesLeft: 500,
      dueAtMiles: 125_000,
    });

    // The unit's own interval overrides the program's.
    await ok(
      send(owner, "PATCH", `/v1/maintenance/programs/${p.id}/units/${truck.id}`, {
        overrides: { [oil?.id as string]: { everyMiles: 15_000 } },
      }),
    );
    due = await ok(send(owner, "GET", `/v1/maintenance/due?unit=${truck.id}`));
    expect(byService(due.items)[oil?.id as string]).toMatchObject({ state: "overdue", dueAtMiles: 115_000 });

    // Completing a record for DOT resets it.
    const fix = await ok(
      open(owner, { truckId: truck.id, category: "inspection", description: "DOT", serviceId: dot?.id }),
      201,
    );
    due = await ok(send(owner, "GET", `/v1/maintenance/due?unit=${truck.id}`));
    expect(byService(due.items)[dot?.id as string]).toMatchObject({ openMaintenanceId: fix.id });
    await ok(send(owner, "POST", `/v1/maintenance/${fix.id}/complete`, {}));
    due = await ok(send(owner, "GET", `/v1/maintenance/due?unit=${truck.id}&state=ok`));
    expect(byService(due.items)[dot?.id as string]).toMatchObject({
      state: "ok",
      daysLeft: 30,
      lastDone: { maintenanceId: fix.id },
    });

    // A service from another program is refused on this unit.
    const other = await ok(
      send(owner, "POST", "/v1/maintenance/programs", {
        name: `PM-B ${n}`,
        appliesTo: "truck",
        services: [{ name: "Grease", category: "preventive_maintenance", everyDays: 7 }],
      }),
      201,
    );
    await refused(
      open(owner, { truckId: truck.id, serviceId: (other.services as Rec[])[0]?.id }),
      422,
      "link-unavailable",
    );

    // Archiving the program stops its reminders.
    await ok(send(owner, "PATCH", `/v1/maintenance/programs/${p.id}`, { archived: true }));
    due = await ok(send(owner, "GET", `/v1/maintenance/due?unit=${truck.id}`));
    expect(due.items).toEqual([]);
    const listed = await ok(send(owner, "GET", "/v1/maintenance/programs?archived=true"));
    expect((listed.items as Rec[]).map((x) => x.id)).toContain(p.id);
  });

  it("says which readings it counted from and the day each was read", async () => {
    const truck = await newTruck();
    const p = await ok(
      send(owner, "POST", "/v1/maintenance/programs", {
        name: `PM-R ${n}`,
        appliesTo: "truck",
        services: [{ name: "Oil", category: "oil_change", everyMiles: 25_000, everyEngineHours: 500 }],
      }),
      201,
    );
    await ok(
      send(owner, "POST", `/v1/maintenance/programs/${p.id}/units`, {
        units: [
          { unitId: truck.id, startedOn: daysAgo(90), startOdometer: 100_000, startEngineHours: 1_000 },
        ],
      }),
    );
    const read = async () => {
      const [item] = (await ok(send(owner, "GET", `/v1/maintenance/due?unit=${truck.id}&state=ok`)))
        .items as Rec[];
      return item;
    };
    const fuel = (odometer: number, incurredOn: string) =>
      ok(
        send(owner, "POST", "/v1/expenses", {
          category: "fuel",
          amount: 100,
          paidBy: "company",
          truckId: truck.id,
          odometer,
          incurredOn,
        }),
        201,
      );
    const position = (odometerMiles: number, recordedAt: Date) =>
      t.db.insert(positionTable).values({
        truckId: truck.id as string,
        reportedBy: reporter,
        recordedAt,
        lat: 40,
        lng: -90,
        odometerMiles: odometerMiles.toFixed(1),
        source: "integration",
      });

    const reporter = (await t.db.select({ id: principal.id }).from(principal).limit(1))[0]?.id as string;

    // The start in the program is not a reading.
    expect(await read()).toMatchObject({
      needsReading: true,
      milesLeft: null,
      current: { odometer: null, odometerReadOn: null, engineHours: null, engineHoursReadOn: null },
    });

    // A completed record: the day the work was done, for both.
    const done = { completedOn: daysAgo(60), odometer: 104_000, engineHours: 1_100.5 };
    await ok(open(owner, { truckId: truck.id, complete: done }), 201);
    expect(await read()).toMatchObject({
      milesLeft: 21_000,
      engineHoursLeft: 399.5,
      current: {
        odometer: 104_000,
        odometerReadOn: daysAgo(60),
        engineHours: 1_100.5,
        engineHoursReadOn: daysAgo(60),
      },
    });

    // A higher odometer on an expense moves the odometer alone; a lower one
    // typed later moves nothing.
    await fuel(106_000, daysAgo(30));
    await fuel(16_000, daysAgo(5));
    expect((await read())?.current).toEqual({
      odometer: 106_000,
      odometerReadOn: daysAgo(30),
      engineHours: 1_100.5,
      engineHoursReadOn: daysAgo(60),
    });

    // The same reading again, later: the later day, whichever source is older.
    await fuel(106_000, daysAgo(20));
    await fuel(106_000, daysAgo(25));
    expect((await read())?.current).toMatchObject({ odometer: 106_000, odometerReadOn: daysAgo(20) });
    await position(106_000.7, new Date(Date.now() - 10 * 86_400_000));
    expect((await read())?.current).toMatchObject({ odometer: 106_000, odometerReadOn: daysAgo(10) });

    // The latest position, on the fleet's day: 03:00 UTC is the evening before in Chicago.
    await position(107_250.9, new Date(`${daysAgo(3)}T03:00:00Z`));
    expect(await read()).toMatchObject({
      milesLeft: 17_750,
      current: { odometer: 107_250, odometerReadOn: daysAgo(3) },
    });
    // A terminal's zone may be a name Postgres does not know, or an offset it reads backwards.
    const home = await ok(
      send(owner, "POST", "/v1/terminals", { name: `Home ${n}`, timezone: "US/Central", isDefault: true }),
      201,
    );
    for (const zone of ["US/Central", "-05:00"]) {
      await t.db.update(terminal).set({ timezone: zone }).where(eq(terminal.id, home.id));
      expect((await read())?.current).toMatchObject({ odometer: 107_250, odometerReadOn: daysAgo(4) });
    }
    await t.db.update(terminal).set({ timezone: "UTC" }).where(eq(terminal.id, home.id));
  });

  it("keeps the day a record's readings were taken through its states", async () => {
    const { truckId, current } = await reader();
    const set = (id: string, values: Partial<typeof maintenanceRecord.$inferInsert>) =>
      t.db.update(maintenanceRecord).set(values).where(eq(maintenanceRecord.id, id));

    // Entered when the job was opened 45 days ago; completing it today
    // without a reading does not make that one today's.
    const m = await ok(open(owner, { truckId, odometer: 100_000, engineHours: 900 }), 201);
    expect(await current()).toEqual(on(100_000, daysAgo(0), 900, daysAgo(0)));
    await set(m.id, { odometerReadOn: daysAgo(45), engineHoursReadOn: daysAgo(45) });
    await ok(send(owner, "POST", `/v1/maintenance/${m.id}/complete`, {}));
    expect(await current()).toEqual(on(100_000, daysAgo(45), 900, daysAgo(45)));
    // A correction afterwards is of the reading taken then.
    await ok(send(owner, "PATCH", `/v1/maintenance/${m.id}`, { odometer: 100_100 }));
    expect(await current()).toEqual(on(100_100, daysAgo(45), 900, daysAgo(45)));

    // On a job in hand a new reading is today's, and only the one that changed.
    await ok(send(owner, "POST", `/v1/maintenance/${m.id}/reopen`));
    await ok(send(owner, "PATCH", `/v1/maintenance/${m.id}`, { odometer: 100_200, engineHours: 900 }));
    expect(await current()).toEqual(on(100_200, daysAgo(0), 900, daysAgo(45)));
    // Given with the completion: the day the work was done. The one already
    // there is not from after it either.
    await ok(
      send(owner, "POST", `/v1/maintenance/${m.id}/complete`, { completedOn: daysAgo(2), engineHours: 950 }),
    );
    expect(await current()).toEqual(on(100_200, daysAgo(2), 950, daysAgo(2)));
    await ok(send(owner, "PATCH", `/v1/maintenance/${m.id}`, { odometer: null }));
    expect(await current()).toEqual(on(null, null, 950, daysAgo(2)));

    // Past work: its readings are of the day it was done, wherever they are given.
    await ok(
      open(owner, { truckId, odometer: 101_000, complete: { completedOn: daysAgo(9), engineHours: 960 } }),
      201,
    );
    expect(await current()).toEqual(on(101_000, daysAgo(9), 960, daysAgo(9)));

    // A row from before the days were kept: completed, else the earlier of
    // started and entered, on the fleet's day.
    const old = await ok(open(owner, { truckId, odometer: 102_000 }), 201);
    await set(old.id, { odometerReadOn: null, createdAt: new Date(`${daysAgo(20)}T03:00:00Z`) });
    expect(await current()).toMatchObject({ odometer: 102_000, odometerReadOn: daysAgo(20) });
    await t.db.update(terminal).set({ timezone: "US/Central" }).where(eq(terminal.isDefault, true));
    expect(await current()).toMatchObject({ odometer: 102_000, odometerReadOn: daysAgo(21) });
    await t.db.update(terminal).set({ timezone: "UTC" }).where(eq(terminal.isDefault, true));
    await set(old.id, { startedAt: new Date(`${daysAgo(30)}T12:00:00Z`) });
    expect(await current()).toMatchObject({ odometer: 102_000, odometerReadOn: daysAgo(30) });
    await ok(send(owner, "POST", `/v1/maintenance/${old.id}/complete`, { completedOn: daysAgo(25) }));
    expect(await current()).toMatchObject({ odometer: 102_000, odometerReadOn: daysAgo(30) });
    // Completed before the upgrade.
    await set(old.id, { odometerReadOn: null, startedAt: null, createdAt: new Date() });
    expect(await current()).toMatchObject({ odometer: 102_000, odometerReadOn: daysAgo(25) });
    // Reopening it keeps that day, though it was entered later.
    await ok(send(owner, "POST", `/v1/maintenance/${old.id}/reopen`));
    expect(await current()).toMatchObject({ odometer: 102_000, odometerReadOn: daysAgo(25) });
    // Correcting one cancelled before the upgrade keeps the day it was entered.
    await ok(send(owner, "POST", `/v1/maintenance/${old.id}/cancel`, { reason: "Not needed" }));
    await set(old.id, { odometerReadOn: null, createdAt: new Date(`${daysAgo(40)}T12:00:00Z`) });
    await ok(send(owner, "PATCH", `/v1/maintenance/${old.id}`, { odometer: 102_100 }));
    expect(await current()).toMatchObject({ odometer: 102_100, odometerReadOn: daysAgo(40) });
  });

  it("renames and swaps services, keeping their ids", async () => {
    const p = await ok(
      send(owner, "POST", "/v1/maintenance/programs", {
        name: `PM-C ${n}`,
        appliesTo: "trailer",
        services: [
          { name: "A", category: "other", everyDays: 10 },
          { name: "B", category: "other", everyDays: 20 },
        ],
      }),
      201,
    );
    const [a, b] = p.services as Rec[];
    const swapped = await ok(
      send(owner, "PATCH", `/v1/maintenance/programs/${p.id}`, {
        services: [
          { id: a?.id, name: "B", category: "other", everyDays: 10 },
          { id: b?.id, name: "A", category: "other", everyDays: 20 },
        ],
      }),
    );
    expect((swapped.services as Rec[]).map((s) => [s.id, s.name])).toEqual([
      [a?.id, "B"],
      [b?.id, "A"],
    ]);
  });

  it("warns dispatch of overdue maintenance but does not block it", async () => {
    const truck = await newTruck();
    await createUser(t, { username: `mt-drv-${n}`, password: PASSWORD, roles: ["driver"] });
    const [pr] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, `mt-drv-${n}`));
    const driver = await ok(
      send(owner, "POST", "/v1/drivers", { name: `Driver ${n}`, principalId: pr?.id }),
      201,
    );
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driver.id] }));
    const p = await ok(
      send(owner, "POST", "/v1/maintenance/programs", {
        name: `PM-D ${n}`,
        appliesTo: "truck",
        services: [{ name: "Brakes check", category: "brakes", everyDays: 5 }],
      }),
      201,
    );
    await ok(
      send(owner, "POST", `/v1/maintenance/programs/${p.id}/units`, {
        units: [{ unitId: truck.id, startedOn: daysAgo(6) }],
      }),
    );
    const day = daysAgo(-3);
    const load = await ok(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: [
          { type: "pickup", facilityId: pickup, appointmentStart: `${day}T08:00` },
          { type: "delivery", facilityId: delivery, appointmentStart: `${day}T18:00` },
        ],
        rateItems: [{ type: "linehaul", amount: 1000 }],
      }),
      201,
    );
    const trip = await ok(
      send(dispatcher, "POST", "/v1/trips", {
        truckId: truck.id,
        driverId: driver.id,
        stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
      }),
      201,
    );
    const dispatched = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    expect((dispatched.warnings as string[]).join(" ")).toContain(
      `Truck ${truck.unitNumber}: Brakes check is overdue`,
    );
  });

  it("tells the office once a day what has fallen due", async () => {
    const truck = await newTruck();
    const p = await ok(
      send(owner, "POST", "/v1/maintenance/programs", {
        name: `PM-E ${n}`,
        appliesTo: "truck",
        services: [{ name: "Reefer service", category: "reefer", everyDays: 30 }],
      }),
      201,
    );
    await ok(
      send(owner, "POST", `/v1/maintenance/programs/${p.id}/units`, {
        units: [{ unitId: truck.id, startedOn: daysAgo(20) }],
      }),
    );
    // Prime the audience, as the notification routes do.
    await ok(send(owner, "GET", "/v1/notifications"));
    await ok(send(safety, "GET", "/v1/notifications"));
    await ok(send(driverUser, "GET", "/v1/notifications"));
    const now = new Date(`${ymd(new Date())}T18:00:00Z`);
    expect(await scanMaintenanceDue(t.db, now, 6)).toBeGreaterThan(0);
    expect(await scanMaintenanceDue(t.db, now, 6)).toBe(0);
    while (await runner.runOnce()) {}
    const rows = await t.db.select().from(notification).where(eq(notification.type, "maintenance.due"));
    const mine = rows.filter((r) => (r.payload as Rec).unitId === truck.id);
    expect(mine.length).toBeGreaterThanOrEqual(2);
    expect(mine.every((r) => r.payload.state === "due_soon")).toBe(true);
    const [driverPrincipal] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, "mt-driver"));
    expect(mine.some((r) => r.recipientPrincipalId === driverPrincipal?.id)).toBe(false);
    const pending = await t.db
      .select()
      .from(job)
      .where(and(eq(job.kind, "notifications.fanout")));
    expect(pending).toEqual([]);
  });
});

describe("guards", () => {
  it("never lets an archived unit take new work", async () => {
    const truck = await newTruck();
    await t.db.update(truckTable).set({ archivedAt: new Date() }).where(eq(truckTable.id, truck.id));
    await refused(open(owner, { truckId: truck.id }), 422, "link-unavailable");
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/maintenance");
  await expectPages(t.app, owner, "/v1/maintenance/programs");
});
