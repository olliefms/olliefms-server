import { inflateRawSync } from "node:zlib";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import {
  events,
  getTenantSetting,
  iftaCrossing,
  iftaGpsDay,
  iftaGpsMiles,
  iftaReturn,
  job,
  notification,
  position,
  principal,
  setTenantSetting,
  truck,
} from "../../src/db/schema/index.js";
import { BOUNDARIES_VERSION } from "../../src/ifta/boundaries.data.js";
import { haversineMiles } from "../../src/ifta/distance.js";
import { scanIftaDue } from "../../src/ifta/due.js";
import { iftaDistanceHandler, runDistance } from "../../src/ifta/job.js";
import {
  BOUNDARIES_KEY,
  currentRedo,
  IFTA_DISTANCE_JOB,
  REDO_KEY,
  type Redo,
} from "../../src/ifta/pending.js";
import { importRates } from "../../src/ifta/rates.js";
import { createJobRunner, type JobRunner, RetryableJobError } from "../../src/jobs/runner.js";
import { fanoutHandler } from "../../src/notifications/fanout.js";
import { iftaKeepFromFilings } from "../../src/positions/store.js";
import { asSystem } from "../../src/tenancy/context.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// The IFTA return (decisions IF8-IF13): rates, fuel from expenses, the
// computation, filing and amendments, and the carrier check.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Line = Record<string, number | string | boolean | null>;

let t: TestApp;
let owner: H;
let dispatcher: H;
let safety: H;
let ownerPrincipal: string;
let n = 0;
let runner: JobRunner;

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
  return (await r.json()) as Rec;
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

async function newTruck(extra: Record<string, unknown> = {}) {
  n += 1;
  return ok(send(owner, "POST", "/v1/trucks", { unitNumber: `IR-${n}`, ...extra }), 201);
}

const MEMPHIS: [number, number] = [35.1495, -90.049];
const LITTLE_ROCK: [number, number] = [34.7465, -92.2896];

async function drive(truckId: string, a: [number, number], b: [number, number], start: Date) {
  const miles = haversineMiles(a[0], a[1], b[0], b[1]);
  const minutes = Math.ceil(miles);
  const rows = [];
  for (let i = 0; i <= minutes; i++) {
    const f = i / minutes;
    rows.push({
      truckId,
      recordedAt: new Date(start.getTime() + i * 60_000),
      lat: a[0] + (b[0] - a[0]) * f,
      lng: a[1] + (b[1] - a[1]) * f,
      odometerMiles: null,
      source: "integration" as const,
      reportedBy: ownerPrincipal,
    });
  }
  await t.db.insert(position).values(rows);
}

const fuel = (truckId: string, body: Record<string, unknown>) =>
  ok(
    send(owner, "POST", "/v1/expenses", {
      category: "fuel",
      amount: 100,
      paidBy: "company",
      truckId,
      fuelType: "diesel",
      unit: "gal",
      incurredOn: "2026-08-05",
      ...body,
    }),
    201,
  );

const lineOf = (r: Rec, j: string) =>
  ((r.lines as Line[]) ?? []).find((l) => l.jurisdiction === j && l.fuelType === "diesel") as Line;

let own: string;
let ownUnit: unknown;
let carrierTruck: string;

beforeAll(async () => {
  t = await testApp();
  const builtin = t.builtin;
  runner = createJobRunner({
    db: t.db,
    log: { log() {}, warn() {}, error() {} },
    handlers: [
      fanoutHandler(t.db, {
        config: t.config.notifications,
        ...(builtin ? { entitlement: (tx, id) => builtin.entitlement(tx, id) } : {}),
      }),
    ],
  });
  await createUser(t, { username: "ir-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "ir-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "ir-safety", password: PASSWORD, roles: ["safety"] });
  owner = (await accessTokenFor(t, "ir-owner")).headers;
  dispatcher = (await accessTokenFor(t, "ir-dispatcher")).headers;
  safety = (await accessTokenFor(t, "ir-safety")).headers;
  const [p] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, "ir-owner"));
  ownerPrincipal = p?.id as string;
  await ok(send(owner, "PUT", "/v1/ifta/profile", { baseJurisdiction: "TN" }));
  await t.db.transaction((tx) =>
    importRates(tx, [
      { quarter: "2026-Q3", jurisdiction: "TN", fuelType: "diesel", rate: 0.27, surcharge: 0 },
      { quarter: "2026-Q3", jurisdiction: "AR", fuelType: "diesel", rate: 0.285, surcharge: 0 },
      { quarter: "2026-Q3", jurisdiction: "KY", fuelType: "diesel", rate: 0.246, surcharge: 0.105 },
    ]),
  );
  const made = await newTruck({ axles: 3, registeredWeightLbs: 80000 });
  own = made.id;
  ownUnit = made.unitNumber;
  carrierTruck = (await newTruck({ iftaCoverage: "carrier" })).id;
  await drive(own, MEMPHIS, LITTLE_ROCK, new Date("2026-08-05T14:00:00Z"));
  await drive(carrierTruck, MEMPHIS, LITTLE_ROCK, new Date("2026-08-06T14:00:00Z"));
  await runDistance(t.db, { from: "2026-08-01", to: "2026-08-31" }, new Date(), true);
});

afterAll(async () => {
  await t?.stop();
});

describe("rates", () => {
  it("lists a quarter's rates and refuses a bad quarter", async () => {
    const out = await ok(send(safety, "GET", "/v1/ifta/rates?quarter=2026-q3"));
    expect((out.items as Rec[]).map((r) => r.jurisdiction)).toEqual(["AR", "KY", "TN"]);
    await refused(send(owner, "GET", "/v1/ifta/rates?quarter=2026-Q5"), 400, "validation");
  });
});

describe("the return", () => {
  it("works the quarter out from miles, fuel and rates", async () => {
    await fuel(own, { quantity: 20, jurisdiction: "TN" });
    await fuel(own, { quantity: 37.854, unit: "l", jurisdiction: "AR" });
    const elsewhere = await fuel(own, { quantity: 5, jurisdiction: "KY" });
    await fuel(own, { quantity: 50, fuelType: "def", jurisdiction: "TN" });
    await fuel(own, { quantity: 99, jurisdiction: "TN", incurredOn: "2026-10-02" });
    const r = await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3"));
    expect(r.status).toBe("draft");
    const d = r.draft as Rec;
    expect(d).toMatchObject({
      quarter: "2026-Q3",
      dueOn: "2026-10-31",
      baseJurisdiction: "TN",
      trucks: [{ truckId: own, unitNumber: ownUnit }],
    });
    const [diesel] = d.fuel as Rec[];
    expect(diesel).toMatchObject({ fuelType: "diesel", gallons: 35 });
    const mpg = Math.round(((diesel?.totalMiles as number) / 35) * 100) / 100;
    expect(diesel?.mpg).toBe(mpg);
    const tn = lineOf(d, "TN");
    const ar = lineOf(d, "AR");
    const ky = lineOf(d, "KY");
    expect((tn.totalMiles as number) + (ar.totalMiles as number)).toBe(diesel?.totalMiles);
    expect(tn.taxableGallons).toBe(Math.round((tn.taxableMiles as number) / mpg));
    expect(tn.taxPaidGallons).toBe(20);
    expect(ar.taxPaidGallons).toBe(10);
    expect(tn.tax).toBe(Math.round((tn.netTaxableGallons as number) * 0.27 * 100) / 100);
    // Bought in Kentucky, never driven there: a credit, and a warning.
    expect(ky).toMatchObject({ totalMiles: 0, taxableGallons: 0, taxPaidGallons: 5, netTaxableGallons: -5 });
    expect(ky.tax).toBe(-1.23);
    expect(ky.surcharge).toBe(0);
    const codes = (d.warnings as Rec[]).map((w) => [w.code, w.expenseId ?? w.truckId ?? null]);
    expect(codes).toContainEqual(["fuel_where_truck_was_not", elsewhere.id]);
    expect(d.totalDue).toBe(
      Math.round((d.lines as Line[]).reduce((s, l) => s + (l.due as number), 0) * 100) / 100,
    );
    await refused(send(dispatcher, "GET", "/v1/ifta/returns/2026-Q3"), 403, "insufficient_scope");
    await refused(send(owner, "GET", "/v1/ifta/returns/2026-Q9"), 400, "validation");
    await refused(send(owner, "GET", "/v1/ifta/returns/1999-Q4"), 400, "validation");
    // Safety reads IFTA but not expenses: warnings without expense ids.
    const s = await ok(send(safety, "GET", "/v1/ifta/returns/2026-Q3"));
    const sw = ((s.draft as Rec).warnings as Rec[]).find((w) => w.code === "fuel_where_truck_was_not");
    expect(sw).toBeDefined();
    expect(sw?.expenseId).toBeUndefined();
  });

  it("warns of fuel it cannot count, and leaves out the other fuel type", async () => {
    const before = (await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3"))).draft as Rec;
    const untyped = await fuel(own, { quantity: 4, jurisdiction: "TN", fuelType: undefined });
    const truckless = await fuel(own, { quantity: 3, jurisdiction: "TN", truckId: undefined });
    const gas = await fuel(own, { quantity: 7, jurisdiction: "TN", fuelType: "gasoline" });
    const d = (await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3"))).draft as Rec;
    const codes = (d.warnings as Rec[]).map((w) => [w.code, w.expenseId ?? null]);
    expect(codes).toContainEqual(["fuel_without_type", untyped.id]);
    expect(codes).toContainEqual(["fuel_without_truck", truckless.id]);
    expect(codes).toContainEqual(["mixed_fuel", gas.id]);
    // The untyped fuel counts as diesel; the gasoline and the truckless fuel do not count.
    expect(lineOf(d, "TN").taxPaidGallons).toBe((lineOf(before, "TN").taxPaidGallons as number) + 4);
    expect((d.lines as Line[]).some((l) => l.fuelType === "gasoline")).toBe(false);
    for (const e of [untyped, truckless, gas])
      await ok(send(owner, "POST", `/v1/expenses/${e.id}/void`, { reason: "test" }));
  });

  it("is filed, frozen, shows what changed since, and is amended as the next version", async () => {
    await refused(
      send(owner, "POST", "/v1/ifta/returns/2026-Q3/filings", { filedOn: "2026-09-30" }),
      400,
      "validation",
    );
    const filed = await ok(
      send(owner, "POST", "/v1/ifta/returns/2026-Q3/filings", {
        filedOn: "2026-10-20",
        confirmation: "TN-778812",
        amountPaid: 12.5,
      }),
      201,
    );
    expect(filed).toMatchObject({ version: 1, keepUntil: "2030-10-31", confirmation: "TN-778812" });
    // The same filing again is refused, not a second version.
    await refused(
      send(owner, "POST", "/v1/ifta/returns/2026-Q3/filings", { filedOn: "2026-10-20" }),
      409,
      "ifta-state",
    );
    // Still the same filing when only a warning reads differently now.
    const stored = and(eq(iftaReturn.quarter, "2026-Q3"), eq(iftaReturn.version, 1));
    const [was] = await t.db.select().from(iftaReturn).where(stored);
    const figures = was?.figures as Rec;
    await t.db
      .update(iftaReturn)
      .set({ figures: { ...figures, warnings: [{ code: "jumps", message: "older words" }] } })
      .where(stored);
    await refused(
      send(owner, "POST", "/v1/ifta/returns/2026-Q3/filings", { filedOn: "2026-10-20" }),
      409,
      "ifta-state",
    );
    await t.db.update(iftaReturn).set({ figures }).where(stored);
    // Too old to file, and a quarter with no rates loaded.
    await refused(
      send(owner, "POST", "/v1/ifta/returns/2020-Q1/filings", { filedOn: "2020-05-01" }),
      400,
      "validation",
    );
    const elsewhere = (await newTruck()).id;
    await drive(elsewhere, MEMPHIS, LITTLE_ROCK, new Date("2026-05-05T14:00:00Z"));
    await runDistance(t.db, { from: "2026-05-05", to: "2026-05-05" }, new Date(), true);
    await fuel(elsewhere, { quantity: 30, jurisdiction: "TN", incurredOn: "2026-05-05" });
    await refused(
      send(owner, "POST", "/v1/ifta/returns/2026-Q2/filings", { filedOn: "2026-07-20" }),
      409,
      "ifta-state",
    );
    let r = await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3"));
    expect(r.status).toBe("filed");
    expect(r.changedSinceFiled).toBeNull();
    await fuel(own, { quantity: 12, jurisdiction: "AR", incurredOn: "2026-08-04" });
    r = await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3"));
    expect(r.status).toBe("changed_since_filed");
    const changes = (r.changedSinceFiled as { lines: Line[] }).lines;
    expect(changes.find((c) => c.jurisdiction === "AR")).toMatchObject({ taxPaidGallons: 12 });
    // The filing itself did not move.
    const v1 = await ok(send(safety, "GET", "/v1/ifta/returns/2026-Q3/filings/1"));
    expect(lineOf(v1.figures as Rec, "AR").taxPaidGallons).toBe(10);
    const amended = await ok(
      send(owner, "POST", "/v1/ifta/returns/2026-Q3/filings", { filedOn: "2026-12-01" }),
      201,
    );
    expect(amended).toMatchObject({ version: 2, keepUntil: "2030-12-01" });
    r = await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3"));
    expect(r).toMatchObject({ status: "filed", versions: [{ version: 1 }, { version: 2 }] });
    await refused(send(owner, "GET", "/v1/ifta/returns/2026-Q3/filings/3"), 404, "not-found");
    await refused(
      send(dispatcher, "POST", "/v1/ifta/returns/2026-Q3/filings", { filedOn: "2026-12-01" }),
      403,
      "insufficient_scope",
    );
  });

  it("lets a filing's confirmation, amount paid and notes be corrected, and nothing else", async () => {
    const path = "/v1/ifta/returns/2026-Q3/filings/1";
    const before = await ok(send(owner, "GET", path));
    const second = await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3/filings/2"));
    const fixed = await ok(
      send(safety, "PATCH", path, { confirmation: "TN-778821", amountPaid: 112.5, notes: "Paid by ACH" }),
    );
    const { figures, ...rest } = before;
    expect(fixed).toMatchObject({
      ...rest,
      confirmation: "TN-778821",
      amountPaid: 112.5,
      notes: "Paid by ACH",
    });
    expect(await ok(send(owner, "GET", path))).toMatchObject({ figures, confirmation: "TN-778821" });
    // Fields left out stay; null clears; no change writes no event.
    const cleared = await ok(send(owner, "PATCH", path, { notes: null, amountPaid: 112.5 }));
    expect(cleared).toMatchObject({ confirmation: "TN-778821", amountPaid: 112.5, notes: null });
    await ok(send(owner, "PATCH", path, { amountPaid: 112.5 }));
    await ok(send(owner, "PATCH", path, {}));
    const written = await t.db
      .select()
      .from(events)
      .where(eq(events.type, "ifta_return.updated"))
      .orderBy(events.id);
    expect(written.map((e) => [e.entityId, e.payload])).toEqual([
      [
        before.id,
        {
          quarter: "2026-Q3",
          version: 1,
          changed: ["confirmation", "amountPaid", "notes"],
          before: { confirmation: "TN-778812", amountPaid: 12.5, notes: null },
          after: { confirmation: "TN-778821", amountPaid: 112.5, notes: "Paid by ACH" },
        },
      ],
      [
        before.id,
        {
          quarter: "2026-Q3",
          version: 1,
          changed: ["notes"],
          before: { notes: "Paid by ACH" },
          after: { notes: null },
        },
      ],
    ]);
    // The other version and the return's status did not move.
    expect(await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3/filings/2"))).toEqual(second);
    expect((await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3"))).status).toBe("filed");
    // ifta:write alone is shown nothing of a filing someone else recorded.
    const writer = (await accessTokenFor(t, "ir-safety", [SCOPE.iftaWrite])).headers;
    await refused(send(writer, "GET", path), 403, "insufficient_scope");
    expect(await ok(send(writer, "PATCH", path, {}))).toEqual({});
    await refused(send(owner, "PATCH", path, { filedOn: "2026-10-21" }), 400, "validation");
    await refused(send(owner, "PATCH", path, { figures: {} }), 400, "validation");
    await refused(
      send(owner, "PATCH", "/v1/ifta/returns/2026-Q3/filings/3", { notes: "x" }),
      404,
      "not-found",
    );
    await refused(send(owner, "PATCH", "/v1/ifta/returns/2026-Q9/filings/1", {}), 400, "validation");
    await refused(send(dispatcher, "PATCH", path, { notes: "x" }), 403, "insufficient_scope");
  });

  it("keeps a filing's unit numbers, and gives an older filing's bare ids today's", async () => {
    const path = "/v1/ifta/returns/2026-Q3/filings/2";
    const stored = and(eq(iftaReturn.quarter, "2026-Q3"), eq(iftaReturn.version, 2));
    const trucks = async (h: H = safety) => ((await ok(send(h, "GET", path))).figures as Rec).trucks;
    const draft = async () =>
      ((await ok(send(safety, "GET", "/v1/ifta/returns/2026-Q3"))).draft as Rec).trucks;
    const rename = (unitNumber: unknown) => ok(send(owner, "PATCH", `/v1/trucks/${own}`, { unitNumber }));
    const [was] = await t.db.select().from(iftaReturn).where(stored);
    const figures = was?.figures as Rec;
    await rename("IR-NEW");
    expect(await draft()).toEqual([{ truckId: own, unitNumber: "IR-NEW" }]);
    expect(await trucks()).toEqual([{ truckId: own, unitNumber: ownUnit }]);
    // The unit number alone does not make a new return.
    await refused(
      send(owner, "POST", "/v1/ifta/returns/2026-Q3/filings", { filedOn: "2026-12-01" }),
      409,
      "ifta-state",
    );
    // As filed before unit numbers were kept.
    const old = { ...figures, trucks: [own] };
    await t.db.update(iftaReturn).set({ figures: old }).where(stored);
    const renamed = [{ truckId: own, unitNumber: "IR-NEW" }];
    expect(await trucks()).toEqual(renamed);
    const r = await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3"));
    expect(((r.filed as Rec).figures as Rec).trucks).toEqual(renamed);
    expect(r.status).toBe("filed");
    const fixed = await ok(send(owner, "PATCH", path, { notes: "x" }));
    expect((fixed.figures as Rec).trucks).toEqual(renamed);
    await ok(send(owner, "PATCH", path, { notes: null }));
    expect((await send(owner, "GET", "/v1/ifta/returns/2026-Q3/audit?version=2")).status).toBe(200);
    await refused(
      send(owner, "POST", "/v1/ifta/returns/2026-Q3/filings", { filedOn: "2026-12-01" }),
      409,
      "ifta-state",
    );
    const [now] = await t.db.select().from(iftaReturn).where(stored);
    expect(now?.figures).toEqual(old);
    await t.db.update(iftaReturn).set({ figures }).where(stored);
    await rename(ownUnit);
  });

  it("warns of jumps only on days no trip sheet covers", async () => {
    // Parked in Memphis for an hour, then in Dallas a minute later.
    const jump = async (truckId: string, day: string) => {
      const start = Date.parse(`${day}T15:00:00Z`);
      await t.db.insert(position).values(
        Array.from({ length: 24 }, (_, i) => {
          const [lat, lng] = i < 12 ? MEMPHIS : ([32.7767, -96.797] as const);
          return {
            truckId,
            recordedAt: new Date(start + (i < 12 ? i * 5 : 56 + (i - 12) * 5) * 60_000),
            lat,
            lng,
            odometerMiles: null,
            source: "integration" as const,
            reportedBy: ownerPrincipal,
          };
        }),
      );
    };
    const [a, b] = [(await newTruck()).id, (await newTruck()).id];
    await jump(a, "2026-02-03");
    await jump(a, "2026-02-10");
    await jump(b, "2026-02-03");
    await runDistance(t.db, { from: "2026-02-01", to: "2026-02-28" }, new Date(), true);
    const jumps = async () => {
      const r = await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q1"));
      return Object.fromEntries(
        ((r.draft as Rec).warnings as Rec[])
          .filter((w) => w.code === "jumps")
          .map((w) => [w.truckId, /jumped (\d+) time/.exec(w.message as string)?.[1]]),
      );
    };
    const sheet = (day: string) =>
      ok(
        send(owner, "POST", "/v1/ifta/trip-sheets", {
          truckId: a,
          startOn: day,
          endOn: day,
          lines: [{ jurisdiction: "TN", miles: 5 }],
        }),
        201,
      );
    expect(await jumps()).toEqual({ [a]: "2", [b]: "1" });
    await sheet("2026-02-03");
    expect(await jumps()).toEqual({ [a]: "1", [b]: "1" });
    const second = await sheet("2026-02-10");
    expect(await jumps()).toEqual({ [b]: "1" });
    // The sheet archived, its day's GPS counts again, jump and all.
    await ok(send(owner, "PATCH", `/v1/ifta/trip-sheets/${second.id}`, { archived: true }));
    expect(await jumps()).toEqual({ [a]: "1", [b]: "1" });
  });

  describe("when the state lines change (BL5)", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    let id: string;
    const run = () => runDistance(t.db, {}, now, true);
    // A day as older lines might have left it, with no position since.
    const spoil = () =>
      t.db
        .update(iftaGpsMiles)
        .set({ jurisdiction: "MS" })
        .where(and(eq(iftaGpsMiles.truckId, id), eq(iftaGpsMiles.jurisdiction, "TN")));
    const states = async (day: string) =>
      (
        await t.db
          .select({ code: iftaGpsMiles.jurisdiction })
          .from(iftaGpsMiles)
          .where(and(eq(iftaGpsMiles.truckId, id), eq(iftaGpsMiles.day, day)))
      )
        .map((r) => r.code)
        .sort();
    const [FILED, OPEN] = ["2026-08-20", "2026-11-20"];
    const PLACE: Redo = { id: "test", version: BOUNDARIES_VERSION, quarters: ["2026-Q4"], after: null };
    const queued = () => t.db.select().from(job).where(eq(job.kind, IFTA_DISTANCE_JOB));

    beforeAll(async () => {
      id = (await newTruck()).id;
      await drive(id, MEMPHIS, LITTLE_ROCK, new Date(`${FILED}T14:00:00Z`));
      await drive(id, MEMPHIS, LITTLE_ROCK, new Date(`${OPEN}T15:00:00Z`));
      await run();
      await t.db
        .update(position)
        .set({ receivedAt: new Date("2026-08-20T20:00:00Z") })
        .where(eq(position.truckId, id));
    });
    afterAll(async () => {
      await t.db.delete(job).where(eq(job.kind, IFTA_DISTANCE_JOB));
      await t.db.delete(position).where(eq(position.truckId, id));
      for (const table of [iftaGpsMiles, iftaGpsDay, iftaCrossing])
        await t.db.delete(table).where(eq(table.truckId, id));
    });

    it("works out unfiled quarters again, once, and leaves filed ones", async () => {
      const filing = await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3/filings/2"));
      await spoil();
      await run();
      expect(await states(OPEN)).toEqual(["AR", "MS"]);
      await setTenantSetting(t.db, BOUNDARIES_KEY, "older");
      await run();
      expect(await states(OPEN)).toEqual(["AR", "TN"]);
      expect(await states(FILED)).toEqual(["AR", "MS"]);
      expect(await getTenantSetting(t.db, BOUNDARIES_KEY)).toBe(BOUNDARIES_VERSION);
      // A recompute redoes the filed quarter's days; the filing itself stays.
      await runDistance(t.db, { from: FILED, to: FILED }, new Date(), true);
      expect(await states(FILED)).toEqual(["AR", "TN"]);
      expect(await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3/filings/2"))).toEqual(filing);
    });

    it("goes on from where a lost run stopped, and refuses a filing meanwhile", async () => {
      await spoil();
      await setTenantSetting(t.db, BOUNDARIES_KEY, "older");
      // The hourly plan queues the redo and says what it covers.
      await runDistance(t.db, {}, now);
      const jobs = await queued();
      expect(jobs.filter((j) => j.payload.redo)).toHaveLength(1);
      // The other trucks' positions are new to the plan, so their work waits too.
      await t.db.delete(job).where(sql`${job.payload} ? 'work'`);
      const redo = (await currentRedo(t.db)) as Redo;
      expect(redo.quarters).toEqual(["2026-Q4", "2026-Q2", "2026-Q1", "2025-Q4"]);
      expect(await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q2"))).toMatchObject({ recomputing: true });
      expect(await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3"))).toMatchObject({ recomputing: false });
      await refused(
        send(owner, "POST", "/v1/ifta/returns/2026-Q2/filings", { filedOn: "2026-07-20" }),
        409,
        "ifta-state",
      );
      // The job is lost: nothing is marked done, and the next plan queues it again.
      await t.db.delete(job).where(eq(job.kind, IFTA_DISTANCE_JOB));
      expect(await getTenantSetting(t.db, BOUNDARIES_KEY)).toBe("older");
      await runDistance(t.db, {}, now);
      expect((await queued()).filter((j) => j.payload.redo)).toHaveLength(1);
      // Trucks up to the last one done are not done again.
      await setTenantSetting(t.db, REDO_KEY, { ...redo, after: id });
      await runDistance(t.db, { redo: true }, now, true);
      expect(await states(OPEN)).toEqual(["AR", "MS"]);
      expect(await getTenantSetting(t.db, BOUNDARIES_KEY)).toBe(BOUNDARIES_VERSION);
      await t.db.delete(job).where(eq(job.kind, IFTA_DISTANCE_JOB));
      expect(await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q2"))).toMatchObject({ recomputing: false });
    });

    it("leaves a quarter filed after the redo was planned", async () => {
      await spoil();
      await setTenantSetting(t.db, BOUNDARIES_KEY, "older");
      const quarters = ["2026-Q3", "2026-Q4"];
      await setTenantSetting(t.db, REDO_KEY, { ...PLACE, quarters });
      await runDistance(t.db, { redo: true }, now, true);
      expect(await states(FILED)).toEqual(["AR", "MS"]);
      expect(await states(OPEN)).toEqual(["AR", "TN"]);
    });

    it("skips a truck that keeps failing, and finishes", async () => {
      await spoil();
      await setTenantSetting(t.db, BOUNDARIES_KEY, "older");
      await setTenantSetting(t.db, REDO_KEY, PLACE);
      await t.db.execute(sql`create function ifta_test_fail() returns trigger language plpgsql as
        $$ begin raise exception 'no room'; end $$`);
      await t.db.execute(sql`create trigger ifta_test_fail before insert on ifta_gps_miles
        for each row when (new.truck_id = ${sql.raw(`'${id}'`)}) execute function ifta_test_fail()`);
      const redo = () => runDistance(t.db, { redo: true }, now, true);
      try {
        for (let times = 1; times <= 5; times++) {
          await expect(redo()).rejects.toThrow();
          expect((await currentRedo(t.db))?.failing).toEqual({ truckId: id, times });
        }
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        await redo();
        expect(log.mock.calls.flat().join()).toContain(id);
        log.mockRestore();
      } finally {
        await t.db.execute(sql`drop trigger ifta_test_fail on ifta_gps_miles`);
        await t.db.execute(sql`drop function ifta_test_fail`);
      }
      expect(await states(OPEN)).toEqual(["AR", "MS"]);
      expect(await getTenantSetting(t.db, BOUNDARIES_KEY)).toBe(BOUNDARIES_VERSION);
    });

    it("does the work once when two instances run it, and leaves no place behind", async () => {
      await spoil();
      await setTenantSetting(t.db, BOUNDARIES_KEY, "older");
      await setTenantSetting(t.db, REDO_KEY, PLACE);
      await Promise.all([1, 2, 3].map(() => runDistance(t.db, { redo: true }, now, true)));
      await runDistance(t.db, { redo: true }, now, true);
      expect(await states(OPEN)).toEqual(["AR", "TN"]);
      expect(await getTenantSetting(t.db, BOUNDARIES_KEY)).toBe(BOUNDARIES_VERSION);
      expect(await getTenantSetting(t.db, REDO_KEY)).toBeNull();
    });

    it("tries a failed slice of work again, and waits for it", async () => {
      await t.db.delete(job).where(eq(job.kind, IFTA_DISTANCE_JOB));
      const work = [{ truckId: id, from: "2026-05-01", to: "2026-05-02" }];
      await t.db.insert(job).values({
        kind: IFTA_DISTANCE_JOB,
        payload: { work },
        status: "failed",
        attempts: 5,
        maxAttempts: 5,
      });
      expect(await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q2"))).toMatchObject({ recomputing: true });
      await runDistance(t.db, {}, new Date());
      const [again] = (await queued()).filter(
        (j) => (j.payload.work as { from: string }[])?.[0]?.from === "2026-05-01",
      );
      expect(again).toMatchObject({ status: "queued", attempts: 0 });
      await t.db.delete(job).where(eq(job.kind, IFTA_DISTANCE_JOB));
    });

    it("says a quarter is waiting for a recompute", async () => {
      await ok(
        send(owner, "POST", "/v1/ifta/distance/recompute", { from: "2026-07-01", to: "2026-09-30" }),
        202,
      );
      expect(await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3"))).toMatchObject({ recomputing: true });
      expect(await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q2"))).toMatchObject({ recomputing: false });
    });

    it("tries again after any error", async () => {
      const broken = {
        select: () => {
          throw new Error("connection lost");
        },
      } as unknown as typeof t.db;
      await expect(iftaDistanceHandler(broken).run({}, {} as never)).rejects.toBeInstanceOf(
        RetryableJobError,
      );
    });
  });

  it("keeps positions for a quarter filed late (IF14)", async () => {
    await t.db.insert(iftaReturn).values({
      quarter: "2021-Q1",
      version: 1,
      filedOn: "2024-03-01",
      figures: {},
      keepUntil: "2028-03-01",
    });
    const keep = await asSystem(() => iftaKeepFromFilings(t.db, new Date("2026-12-21T00:00:00Z")));
    expect(keep.toISOString().slice(0, 10)).toBe("2021-01-01");
  });
});

describe("carrier check (IF13)", () => {
  it("sets what the carrier charged against what the truck's miles and fuel come to", async () => {
    await fuel(carrierTruck, { quantity: 30, jurisdiction: "AR", incurredOn: "2026-08-06" });
    const charge = await ok(
      send(owner, "POST", "/v1/expenses", {
        category: "fuel_tax",
        amount: 40,
        paidBy: "driver",
        truckId: carrierTruck,
        vendor: "Carrier settlement",
        incurredOn: "2026-08-31",
      }),
      201,
    );
    const out = await ok(send(owner, "GET", "/v1/ifta/carrier-check/2026-Q3"));
    const [item] = out.items as Rec[];
    expect(item).toMatchObject({ truckId: carrierTruck, charged: 40 });
    expect(item?.difference).toBe(Math.round((40 - (item?.expected as number)) * 100) / 100);
    expect(((item?.charges ?? []) as Rec[])[0]?.id).toBe(charge.id);
    // The fleet's own return leaves the carrier's truck out.
    const r = await ok(send(owner, "GET", "/v1/ifta/returns/2026-Q3"));
    expect((r.draft as Rec).trucks).toEqual([{ truckId: own, unitNumber: ownUnit }]);
    // Safety reads IFTA but not expenses: the total, not the charges.
    const s = await ok(send(safety, "GET", "/v1/ifta/carrier-check/2026-Q3"));
    expect((s.items as Rec[])[0]).toMatchObject({ charged: 40, charges: [] });
  });
});

describe("outputs (IF15)", () => {
  const get = (h: H, path: string) => t.app.request(path, { headers: h });

  it("prints the return as CSV and PDF, draft or a filed version", async () => {
    const r = await get(owner, "/v1/ifta/returns/2026-Q3/csv?version=1");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/csv");
    expect(r.headers.get("content-disposition")).toContain("IFTA-2026-Q3-v1.csv");
    const text = await r.text();
    expect(text).toContain("status,filed version 1");
    expect(text).toMatch(/\r\nTN,diesel,yes,/);
    const draft = await (await get(owner, "/v1/ifta/returns/2026-Q3/csv")).text();
    expect(draft).toContain("status,draft");
    const pdf = await get(safety, "/v1/ifta/returns/2026-Q3/pdf?version=2");
    expect(pdf.status).toBe(200);
    expect(new TextDecoder().decode((await pdf.arrayBuffer()).slice(0, 5))).toBe("%PDF-");
    await refused(get(owner, "/v1/ifta/returns/2026-Q3/pdf?version=9"), 404, "not-found");
    await refused(get(dispatcher, "/v1/ifta/returns/2026-Q3/csv"), 403, "insufficient_scope");
  });

  it("packs the audit records, each to who may see them", async () => {
    const unzip = async (h: H) => {
      const r = await get(h, "/v1/ifta/returns/2026-Q3/audit?version=1");
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("application/zip");
      expect(r.headers.get("content-disposition")).toMatch(/^attachment; /);
      const buf = Buffer.from(await r.arrayBuffer());
      expect(buf.readUInt32LE(0)).toBe(0x04034b50);
      // The entries, from the central directory.
      const out = new Map<string, string>();
      let at = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      const count = buf.readUInt16LE(at + 10);
      at = buf.readUInt32LE(at + 16);
      for (let i = 0; i < count; i++) {
        const len = buf.readUInt16LE(at + 28);
        const name = buf.subarray(at + 46, at + 46 + len).toString();
        const size = buf.readUInt32LE(at + 20);
        const local = buf.readUInt32LE(at + 42);
        const method = buf.readUInt16LE(local + 8);
        const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const data = buf.subarray(start, start + size);
        out.set(name, (method === 8 ? inflateRawSync(data) : data).toString());
        at += 46 + len + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
      }
      return out;
    };
    const files = async (h: H) => [...(await unzip(h)).keys()];
    const mine = await unzip(owner);
    expect(mine.get("README.txt")).toContain("return.csv is the return as filed");
    expect(mine.get("fuel.csv")?.split("\r\n")[0]).toMatch(/,in_return,warnings$/);
    const crossingOf = (m: Map<string, string>) => (m.get("crossings.csv") ?? "").split("\r\n")[1] ?? "";
    expect(crossingOf(mine)).toMatch(
      /^IR-\d+,2026-08-0\d,2026-08-0\dT[\d:.]+Z,TN,AR,3\d\.\d{4},-9\d\.\d{4},/,
    );
    // Safety: no positions:read, so no crossing time or place.
    expect(crossingOf(await unzip(safety))).toMatch(/^IR-\d+,2026-08-0\d,,TN,AR,,,/);
    expect(await files(owner)).toEqual([
      "return.csv",
      "gps-days.csv",
      "crossings.csv",
      "trip-sheets.csv",
      "fuel.csv",
      "README.txt",
    ]);
    // Safety: no expenses:read, so no fuel purchases.
    expect(await files(safety)).not.toContain("fuel.csv");
  });

  it("gives a truck's raw GPS readings to positions:read only", async () => {
    const r = await get(owner, `/v1/ifta/trucks/${own}/positions.csv?quarter=2026-Q3`);
    expect(r.status).toBe(200);
    const lines = (await r.text()).trim().split("\r\n");
    expect(lines[0]).toBe("truck_id,recorded_at_utc,latitude,longitude,odometer_miles,speed_mph,source");
    expect(lines.length).toBeGreaterThan(100);
    expect(lines[1]).toMatch(/^[0-9a-f-]+,2026-08-05T14:00:00.000Z,35.1495,-90.0490,/);
    await refused(
      get(safety, `/v1/ifta/trucks/${own}/positions.csv?quarter=2026-Q3`),
      403,
      "insufficient_scope",
    );
  });
});

describe("due notice (IF15)", () => {
  it("reminds ifta:read holders of an unfiled return before and after it is due", async () => {
    await ok(send(owner, "GET", "/v1/notifications"));
    await ok(send(dispatcher, "GET", "/v1/notifications"));
    // Q2 2026 is due 2026-07-31 and was never filed.
    // A fleet whose every truck is filed for by its carrier owes no return.
    const owned = await t.db.select({ id: truck.id }).from(truck).where(eq(truck.iftaCoverage, "own"));
    const ids = owned.map((x) => x.id);
    await t.db.update(truck).set({ iftaCoverage: "carrier" }).where(inArray(truck.id, ids));
    expect(await scanIftaDue(t.db, new Date("2026-07-20T18:00:00Z"), 6)).toBe(0);
    await t.db.update(truck).set({ iftaCoverage: "own" }).where(inArray(truck.id, ids));
    expect(await scanIftaDue(t.db, new Date("2026-07-20T18:00:00Z"), 6)).toBe(1);
    expect(await scanIftaDue(t.db, new Date("2026-07-20T19:00:00Z"), 6)).toBe(0);
    // Once per stage, not once a day.
    expect(await scanIftaDue(t.db, new Date("2026-07-21T18:00:00Z"), 6)).toBe(0);
    expect(await scanIftaDue(t.db, new Date("2026-07-10T18:00:00Z"), 6)).toBe(0);
    expect(await scanIftaDue(t.db, new Date("2026-08-02T18:00:00Z"), 6)).toBe(1);
    expect(await scanIftaDue(t.db, new Date("2026-08-03T18:00:00Z"), 6)).toBe(0);
    // Q3 is filed: nothing about it.
    expect(await scanIftaDue(t.db, new Date("2026-10-25T18:00:00Z"), 6)).toBe(0);
    while (await runner.runOnce()) {}
    const rows = await t.db.select().from(notification).where(eq(notification.type, "ifta.due"));
    expect(new Set(rows.map((r) => (r.payload as Rec).stage))).toEqual(new Set(["soon", "overdue"]));
    const [d] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, "ir-dispatcher"));
    expect(rows.some((r) => r.recipientPrincipalId === d?.id)).toBe(false);
    expect(rows.some((r) => r.recipientPrincipalId === ownerPrincipal)).toBe(true);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/ifta/trip-sheets?archived=any");
});
