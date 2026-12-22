import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events, position, principal } from "../../src/db/schema/index.js";
import { haversineMiles } from "../../src/ifta/distance.js";
import { MAX_QUEUED_RECOMPUTES, runDistance } from "../../src/ifta/job.js";
import { prunePositions } from "../../src/positions/store.js";
import { asSystem } from "../../src/tenancy/context.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// IFTA distance (decisions IF1-IF7, IF14): the profile, miles per
// jurisdiction from positions, trip sheets over GPS days, and positions kept
// for the IFTA record period.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;
let billing: H;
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
  return ok(send(owner, "POST", "/v1/trucks", { unitNumber: `IFTA-${n}`, ...extra }), 201);
}

const MEMPHIS: [number, number] = [35.1495, -90.049];
const LITTLE_ROCK: [number, number] = [34.7465, -92.2896];

// A drive from a to b at 60 mph, a fix every minute, written as the owner's.
async function drive(
  truckId: string,
  a: [number, number],
  b: [number, number],
  start: Date,
  odometer?: number,
) {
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
      odometerMiles: odometer === undefined ? null : (odometer + miles * f).toFixed(1),
      source: "integration" as const,
      reportedBy: ownerPrincipal,
    });
  }
  await t.db.insert(position).values(rows);
  return miles;
}

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "if-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "if-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "if-billing", password: PASSWORD, roles: ["billing"] });
  owner = (await accessTokenFor(t, "if-owner")).headers;
  dispatcher = (await accessTokenFor(t, "if-dispatcher")).headers;
  billing = (await accessTokenFor(t, "if-billing")).headers;
  const [p] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, "if-owner"));
  ownerPrincipal = p?.id as string;
});

afterAll(async () => {
  await t?.stop();
});

describe("IFTA profile", () => {
  it("is not set up until put, takes only a US member state, and links the licence record", async () => {
    await refused(send(owner, "GET", "/v1/ifta/profile"), 404, "not-found");
    await refused(send(owner, "PUT", "/v1/ifta/profile", { baseJurisdiction: "ON" }), 400, "validation");
    await refused(send(owner, "PUT", "/v1/ifta/profile", { baseJurisdiction: "DC" }), 400, "validation");
    const licence = await ok(
      send(owner, "POST", "/v1/compliance/records", {
        kind: "filing",
        type: "ifta_license",
        number: "TN-IFTA-1234",
        expiresOn: "2026-12-31",
      }),
      201,
    );
    const permit = await ok(
      send(owner, "POST", "/v1/compliance/records", { kind: "filing", type: "ucr", expiresOn: "2026-12-31" }),
      201,
    );
    await refused(
      send(owner, "PUT", "/v1/ifta/profile", { baseJurisdiction: "TN", licenseRecordId: permit.id }),
      422,
      "link-unavailable",
    );
    const profile = await ok(
      send(owner, "PUT", "/v1/ifta/profile", { baseJurisdiction: "tn", licenseRecordId: licence.id }),
    );
    expect(profile).toMatchObject({ baseJurisdiction: "TN", licenseNumber: "TN-IFTA-1234" });
    const again = await ok(
      send(owner, "PUT", "/v1/ifta/profile", { baseJurisdiction: "TN", notes: "quarterly" }),
    );
    expect(again).toMatchObject({ id: profile.id, licenseRecordId: null, notes: "quarterly" });
    await refused(send(dispatcher, "GET", "/v1/ifta/profile"), 403, "insufficient_scope");
    const [evt] = await t.db.select().from(events).where(eq(events.type, "ifta_profile.updated"));
    expect(evt?.payload).toMatchObject({ changed: expect.arrayContaining(["licenseRecordId", "notes"]) });
  });
});

describe("trucks", () => {
  it("say who reports their fuel tax", async () => {
    const truck = await newTruck();
    expect(truck).toMatchObject({ iftaCoverage: "own", axles: null, registeredWeightLbs: null });
    const changed = await ok(
      send(owner, "PATCH", `/v1/trucks/${truck.id}`, {
        iftaCoverage: "carrier",
        axles: 3,
        registeredWeightLbs: 80000,
      }),
    );
    expect(changed).toMatchObject({ iftaCoverage: "carrier", axles: 3, registeredWeightLbs: 80000 });
    await refused(
      send(owner, "PATCH", `/v1/trucks/${truck.id}`, { iftaCoverage: "maybe" }),
      400,
      "validation",
    );
  });
});

describe("miles from positions", () => {
  let truckId: string;
  let unitNumber: unknown;
  let straight: number;

  beforeAll(async () => {
    const made = await newTruck();
    truckId = made.id;
    unitNumber = made.unitNumber;
    straight = await drive(truckId, MEMPHIS, LITTLE_ROCK, new Date("2026-10-05T14:00:00Z"));
    await runDistance(t.db, {}, new Date(), true);
  });

  it("splits a drive between the states it crossed", async () => {
    const out = await ok(
      send(owner, "GET", `/v1/ifta/distance?from=2026-10-01&to=2026-12-31&truckId=${truckId}`),
    );
    const items = out.items as Array<Record<string, unknown>>;
    const byCode = Object.fromEntries(items.map((i) => [i.jurisdiction, i]));
    expect(Object.keys(byCode).sort()).toEqual(["AR", "TN"]);
    const total = items.reduce((s, i) => s + (i.miles as number), 0);
    expect(total).toBeCloseTo(straight, 0);
    expect(byCode.AR).toMatchObject({ member: true, gpsMiles: byCode.AR?.miles, tripSheetMiles: 0 });
    // Billing can't read trucks, so each line names its truck's unit.
    const asBilling = await ok(
      send(billing, "GET", `/v1/ifta/distance?from=2026-10-01&to=2026-12-31&truckId=${truckId}`),
    );
    expect((asBilling.items as Rec[]).map((i) => i.unitNumber)).toEqual([unitNumber, unitNumber]);
  });

  it("shows the day, its crossing, and where only with positions:read", async () => {
    const out = await ok(send(owner, "GET", `/v1/ifta/trucks/${truckId}/days?from=2026-10-05&to=2026-10-05`));
    const [day] = out.items as Array<Record<string, unknown>>;
    expect(day).toMatchObject({ day: "2026-10-05", source: "gps", gaps: 0, estimatedMiles: 0 });
    const crossings = day?.crossings as Array<Record<string, unknown>>;
    expect(crossings[0]).toMatchObject({ from: "TN" });
    expect(crossings[0]?.lat).toEqual(expect.any(Number));
    const asBilling = await ok(
      send(billing, "GET", `/v1/ifta/trucks/${truckId}/days?from=2026-10-05&to=2026-10-05`),
    );
    const [b] = asBilling.items as Array<Record<string, unknown>>;
    expect((b?.crossings as Array<Record<string, unknown>> | undefined)?.[0]).toMatchObject({
      from: "TN",
      lat: null,
      lng: null,
    });
    await refused(
      send(dispatcher, "GET", "/v1/ifta/distance?from=2026-10-01&to=2026-10-31"),
      403,
      "insufficient_scope",
    );
  });

  it("is repeatable", async () => {
    await runDistance(t.db, { from: "2026-10-05", to: "2026-10-05" }, new Date(), true);
    const out = await ok(
      send(owner, "GET", `/v1/ifta/distance?from=2026-10-01&to=2026-12-31&truckId=${truckId}`),
    );
    const total = (out.items as Array<{ miles: number }>).reduce((s, i) => s + i.miles, 0);
    expect(total).toBeCloseTo(straight, 0);
  });

  it("lets a trip sheet replace the GPS days it covers", async () => {
    const sheet = await ok(
      send(owner, "POST", "/v1/ifta/trip-sheets", {
        truckId,
        startOn: "2026-10-05",
        endOn: "2026-10-05",
        origin: "Memphis, TN",
        destination: "Little Rock, AR",
        route: "I-40",
        odometerStart: 1000,
        odometerEnd: 1140,
        lines: [
          { jurisdiction: "tn", miles: 2 },
          { jurisdiction: "AR", miles: 138, exemptMiles: 3, exemptReason: "private yard road" },
        ],
      }),
      201,
    );
    expect(sheet).toMatchObject({
      unitNumber,
      miles: 140,
      exemptMiles: 3,
      odometerMiles: 140,
      archived: false,
    });
    const out = await ok(
      send(owner, "GET", `/v1/ifta/distance?from=2026-10-01&to=2026-12-31&truckId=${truckId}`),
    );
    const byCode = Object.fromEntries(
      (out.items as Array<Record<string, unknown>>).map((i) => [i.jurisdiction, i]),
    );
    expect(byCode.AR).toMatchObject({
      miles: 138,
      exemptMiles: 3,
      taxableMiles: 135,
      gpsMiles: 0,
      tripSheetMiles: 138,
    });
    expect(byCode.TN).toMatchObject({ miles: 2, gpsMiles: 0 });
    const days = await ok(
      send(owner, "GET", `/v1/ifta/trucks/${truckId}/days?from=2026-10-05&to=2026-10-05`),
    );
    expect((days.items as Rec[])[0]).toMatchObject({ source: "trip_sheet", tripSheetId: sheet.id });

    // Two live sheets never share a day; a sheet stays in one quarter.
    await refused(
      send(owner, "POST", "/v1/ifta/trip-sheets", {
        truckId,
        startOn: "2026-10-04",
        endOn: "2026-10-06",
        lines: [{ jurisdiction: "TN", miles: 5 }],
      }),
      409,
      "ifta-state",
    );
    await refused(
      send(owner, "POST", "/v1/ifta/trip-sheets", {
        truckId,
        startOn: "2026-09-30",
        endOn: "2026-10-01",
        lines: [{ jurisdiction: "TN", miles: 5 }],
      }),
      400,
      "validation",
    );
    await refused(
      send(owner, "POST", "/v1/ifta/trip-sheets", {
        truckId,
        startOn: "2026-11-01",
        endOn: "2026-11-01",
        lines: [{ jurisdiction: "TN", miles: 5, exemptMiles: 1 }],
      }),
      400,
      "validation",
    );

    // Archived, the GPS day counts again.
    const archived = await ok(send(owner, "PATCH", `/v1/ifta/trip-sheets/${sheet.id}`, { archived: true }));
    expect(archived.archived).toBe(true);
    const back = await ok(
      send(owner, "GET", `/v1/ifta/distance?from=2026-10-01&to=2026-12-31&truckId=${truckId}`),
    );
    expect((back.items as Array<{ tripSheetMiles: number }>).every((i) => i.tripSheetMiles === 0)).toBe(true);
    const list = await ok(send(owner, "GET", `/v1/ifta/trip-sheets?truckId=${truckId}&archived=any`));
    expect((list.items as Rec[]).map((s) => s.id)).toEqual([sheet.id]);
    const seen = await ok(send(billing, "GET", `/v1/ifta/trip-sheets/${sheet.id}`));
    const listed = await ok(send(billing, "GET", `/v1/ifta/trip-sheets?truckId=${truckId}&archived=any`));
    expect([seen, ...(listed.items as Rec[])].map((s) => s.unitNumber)).toEqual([unitNumber, unitNumber]);
    const [evt] = await t.db.select().from(events).where(eq(events.type, "ifta_trip_sheet.updated"));
    expect(evt?.payload).toMatchObject({ changed: ["archived"] });
  });

  it("queues a recompute", async () => {
    const out = await ok(
      send(owner, "POST", "/v1/ifta/distance/recompute", { from: "2026-10-01", to: "2026-10-31" }),
      202,
    );
    expect(out).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    await refused(
      send(owner, "POST", "/v1/ifta/distance/recompute", { from: "2025-01-01", to: "2026-10-31" }),
      400,
      "validation",
    );
    // At most MAX_QUEUED_RECOMPUTES wait at once.
    for (let i = 2; i <= MAX_QUEUED_RECOMPUTES; i++) {
      const day = `2026-09-${String(i).padStart(2, "0")}`;
      await ok(send(owner, "POST", "/v1/ifta/distance/recompute", { from: day, to: day }), 202);
    }
    await refused(
      send(owner, "POST", "/v1/ifta/distance/recompute", { from: "2026-09-20", to: "2026-09-20" }),
      409,
      "ifta-state",
    );
  });

  it("never replaces a day with one worked out from fewer fixes", async () => {
    const before = await ok(
      send(owner, "GET", `/v1/ifta/trucks/${truckId}/days?from=2026-10-05&to=2026-10-05`),
    );
    // The positions are gone (pruned), but the day is the record.
    await t.db.delete(position).where(eq(position.truckId, truckId));
    await runDistance(t.db, { from: "2026-10-04", to: "2026-10-06" }, new Date(), true);
    const after = await ok(
      send(owner, "GET", `/v1/ifta/trucks/${truckId}/days?from=2026-10-05&to=2026-10-05`),
    );
    expect(after.items).toEqual(before.items);
  });

  it("rewrites the day after a late fix, up to the truck's next fix", async () => {
    const late = (await newTruck()).id;
    // Monday's drive, processed long ago.
    const monday = await drive(late, MEMPHIS, LITTLE_ROCK, new Date("2026-10-12T14:00:00Z"));
    await t.db
      .update(position)
      .set({ receivedAt: new Date("2026-10-12T20:00:00Z") })
      .where(eq(position.truckId, late));
    await runDistance(t.db, { from: "2026-10-12", to: "2026-10-12", truckId: late }, new Date(), true);
    // Friday's fixes, in Nashville, arrive now.
    await t.db.insert(position).values({
      truckId: late,
      recordedAt: new Date("2026-10-09T20:00:00Z"),
      lat: 36.1627,
      lng: -86.7816,
      odometerMiles: null,
      source: "integration",
      reportedBy: ownerPrincipal,
    });
    await runDistance(t.db, {}, new Date(), true);
    const out = await ok(send(owner, "GET", `/v1/ifta/trucks/${late}/days?from=2026-10-12&to=2026-10-12`));
    const [day] = out.items as Array<Record<string, unknown>>;
    // Nashville to Memphis now counts on Monday, as a gap.
    expect(day?.gaps).toBe(1);
    expect(day?.miles as number).toBeGreaterThan(monday + 150);
  });
});

describe("position retention (IF14)", () => {
  it("keeps an own truck's points for the IFTA record period, and prunes the rest", async () => {
    const own = (await newTruck()).id;
    const exempt = (await newTruck({ iftaCoverage: "none" })).id;
    const when = new Date("2026-01-10T12:00:00Z");
    await drive(own, MEMPHIS, LITTLE_ROCK, when);
    await drive(exempt, MEMPHIS, LITTLE_ROCK, new Date(when.getTime() + 30_000));
    const count = async (truckId: string) =>
      (await t.db.select({ id: position.id }).from(position).where(eq(position.truckId, truckId))).length;
    const before = await count(own);
    let gone = 0;
    do {
      gone = await asSystem(() =>
        prunePositions(t.db, new Date("2026-02-01T00:00:00Z"), 10_000, new Date("2025-01-01T00:00:00Z")),
      );
    } while (gone >= 10_000);
    expect(await count(own)).toBe(before);
    expect(await count(exempt)).toBe(0);
    // Past the IFTA period they go too.
    await asSystem(() =>
      prunePositions(t.db, new Date("2026-02-01T00:00:00Z"), 10_000, new Date("2026-02-01T00:00:00Z")),
    );
    expect(await count(own)).toBe(0);
  });
});
