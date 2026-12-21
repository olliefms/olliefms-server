import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { iftaReturn, position, principal } from "../../src/db/schema/index.js";
import { haversineMiles } from "../../src/ifta/distance.js";
import { runDistance } from "../../src/ifta/job.js";
import { importRates } from "../../src/ifta/rates.js";
import { iftaKeepFromFilings } from "../../src/positions/store.js";
import { asSystem } from "../../src/tenancy/context.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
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
let carrierTruck: string;

beforeAll(async () => {
  t = await testApp();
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
  own = (await newTruck({ axles: 3, registeredWeightLbs: 80000 })).id;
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
      trucks: [own],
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
    expect((r.draft as Rec).trucks).toEqual([own]);
    // Safety reads IFTA but not expenses: the total, not the charges.
    const s = await ok(send(safety, "GET", "/v1/ifta/carrier-check/2026-Q3"));
    expect((s.items as Rec[])[0]).toMatchObject({ charged: 40, charges: [] });
  });
});
