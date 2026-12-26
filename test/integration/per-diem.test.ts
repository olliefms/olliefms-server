import { inflateSync } from "node:zlib";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  driverAwayDay,
  position,
  principal,
  settlement,
  tripPaySnapshot,
  tripPlan,
  tripStop,
  trip as tripTable,
  truckSeat,
} from "../../src/db/schema/index.js";
import { midnight } from "../../src/fleet/days.js";
import { countDays, runCount } from "../../src/perDiem/count.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Per diem driver pay (docs/design/per-diem.md): its terms, the days away
// counted from positions, what a statement makes of them, and the lock.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const ZONE = "America/Chicago";
const HOUR = 3_600_000;
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Line = { kind: string; amount: number; itemKey: string | null; detail: Rec };
type Day = {
  day: string;
  counts: string | null;
  found: string | null;
  needsReview: boolean;
  [k: string]: unknown;
};
type Place = { lat: number; lng: number };

let t: TestApp;
let owner: H;
let dispatcher: H;
let driverH: H;
let customerId: string;
let terminalId: string;
let home: string;
let reporter: string;
let n = 0;

const HOME: Place = { lat: 32.78, lng: -96.8 };
const AWAY: Place = { lat: 35.15, lng: -90.05 };
const day = (offset: number) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: ZONE }).format(new Date(Date.now() + offset * 24 * HOUR));
// An hour of the day so many days from today, where the terminal is.
const at = (offset: number, hour: number) => midnight(day(offset), ZONE) + hour * HOUR;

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
  const out = (await r.json()) as Rec;
  expect(out.type).toBe(`${PROBLEM}${slug}`);
  return out;
}

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "pd-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "pd-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "pd-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "pd-owner")).headers;
  dispatcher = (await accessTokenFor(t, "pd-dispatcher")).headers;
  driverH = (await accessTokenFor(t, "pd-driver")).headers;
  const [who] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, "pd-owner"));
  reporter = who?.id as string;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Broker" }), 201)).id;
  const place = async (name: string, p: Place) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "Dallas", state: "TX" },
          ...p,
          timezone: ZONE,
        }),
        201,
      )
    ).id;
  home = await place("Yard", HOME);
  terminalId = (
    await ok(
      send(owner, "POST", "/v1/terminals", {
        name: "Home",
        timezone: ZONE,
        isDefault: true,
        facilityId: home,
        payRates: {
          loadedRatePerMile: 0.5,
          deadheadRatePerMile: 0.5,
          extraStopFee: 0,
          detentionRatePerHour: 0,
          freeDwellMinutes: 120,
          lateGraceMinutes: 60,
        },
      }),
      201,
    )
  ).id;
});
afterAll(async () => {
  await t?.stop();
});

const newDriver = (extra: Record<string, unknown> = {}) =>
  ok(send(owner, "POST", "/v1/drivers", { name: `Driver ${++n}`, terminalId, ...extra }), 201);

// A completed trip out and back, from 6:00 on one day to 14:00 on another, with
// the truck heard from every half hour but for the hours left out.
async function tour(driverId: string, out: number, back: number, miles: number, silent?: [number, number]) {
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `PD-${++n}` }), 201);
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: home, appointmentStart: "2026-12-04T15:00" },
        { type: "delivery", facilityId: home, appointmentStart: "2026-12-05T09:00" },
      ],
      rateItems: [{ type: "linehaul", amount: 2000 }],
    }),
    201,
  );
  const trip = await ok(
    send(owner, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId,
      loadedMiles: miles,
      deadheadMiles: 0,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
  for (const s of trip.stops as Rec[]) {
    const now = new Date().toISOString();
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, { actualArrival: now }));
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, { actualDeparture: now }));
  }
  await ok(send(owner, "PUT", `/v1/trips/${trip.id}/completion`));
  const [from, to] = [new Date(at(out, 6)), new Date(at(back, 14))];
  await t.db
    .update(tripTable)
    .set({
      createdAt: from,
      crewSince: from,
      dispatchedAt: from,
      startedAt: from,
      deliveredAt: to,
      completedAt: to,
    })
    .where(eq(tripTable.id, trip.id));
  for (const [i, s] of (trip.stops as Rec[]).entries())
    await t.db
      .update(tripStop)
      .set(i ? { actualArrival: to, actualDeparture: to } : { actualArrival: from, actualDeparture: from })
      .where(eq(tripStop.id, s.id));
  const points: Array<Place & { at: number }> = [{ ...HOME, at: at(out, 6) }];
  const [arrive, leave] = [at(out, 15), at(back, 5)];
  const between = (f: number) => ({
    lat: HOME.lat + (AWAY.lat - HOME.lat) * f,
    lng: HOME.lng + (AWAY.lng - HOME.lng) * f,
  });
  for (let m = at(out, 6.5); m < at(back, 14); m += HOUR / 2) {
    if (silent && m > silent[0] && m < silent[1]) continue;
    const noon = (at(out, 6) + at(out, 14)) / 2;
    const f =
      out === back
        ? 1 - Math.abs(m - noon) / (4 * HOUR)
        : m < arrive
          ? (m - at(out, 6)) / (arrive - at(out, 6))
          : m < leave
            ? 1
            : (at(back, 13.5) - m) / (at(back, 13.5) - leave);
    points.push({ ...between(Math.max(0, Math.min(1, f))), at: m });
  }
  await t.db.insert(position).values(
    points.map((p) => ({
      truckId: truck.id,
      recordedAt: new Date(p.at),
      lat: p.lat,
      lng: p.lng,
      source: "device" as const,
      reportedBy: reporter,
    })),
  );
  return trip;
}

const daysOf = async (driverId: string, h = owner) =>
  (
    (await ok(
      send(h, "GET", `/v1/drivers/${driverId}/days-away?from=${day(-40)}&to=${day(0)}`),
    )) as unknown as {
      items: Day[];
    }
  ).items;
const draftFor = (driverId: string, end = -1) =>
  ok(
    send(owner, "POST", "/v1/settlements", { driverId, periodStart: day(end - 6), periodEnd: day(end) }),
    201,
  );
const approve = (id: string) => send(owner, "POST", `/v1/settlements/${id}/approve`);
const amounts = (s: Rec) => (s.lines as Line[]).map((l) => [l.kind, l.amount]);
const correct = (driverId: string, body: Record<string, unknown>, h = owner) =>
  send(h, "POST", `/v1/drivers/${driverId}/days-away/corrections`, body);

// The page text of a PDF: each content stream inflated, its hex strings decoded.
const textOf = (bytes: Uint8Array) => {
  const raw = Buffer.from(bytes);
  const latin = raw.toString("latin1");
  let out = "";
  for (const m of latin.matchAll(/stream\r?\n/g)) {
    const start = (m.index ?? 0) + m[0].length;
    try {
      out += inflateSync(raw.subarray(start, latin.indexOf("endstream", start)))
        .toString("latin1")
        .replace(/<([0-9A-Fa-f]+)>/g, (_, hex: string) => Buffer.from(hex, "hex").toString("latin1"));
    } catch {
      // Not a deflated stream.
    }
  }
  return out;
};

describe("the terms", () => {
  it("start off, and are read and set by those who keep pay rates", async () => {
    expect(await ok(send(owner, "GET", "/v1/settings/per-diem"))).toMatchObject({
      own: { method: null },
      effective: { method: "none", leavingShare: 75, returningShare: 75, homeMiles: 25 },
    });
    await refused(
      send(dispatcher, "PUT", "/v1/settings/per-diem", { method: "none" }),
      403,
      "insufficient_scope",
    );
    await refused(send(driverH, "GET", "/v1/settings/per-diem"), 403, "insufficient_scope");
    for (const bad of [
      { method: "per_day" },
      { method: "per_mile", dailyAmount: 80 },
      { method: "per_day", dailyAmount: 80, leavingShare: 60 },
      { method: "per_day", dailyAmount: 80.001 },
      { method: "per_day", dailyAmount: 80, startsOn: day(-60) },
    ])
      await refused(send(owner, "PUT", "/v1/settings/per-diem", bad), 400, "validation");
  });

  it("counts nothing while nobody is paid per diem", async () => {
    const d = await newDriver();
    await tour(d.id, -6, -2, 1000);
    await runCount(t.db, { full: true }, 0);
    expect(await daysOf(d.id)).toEqual([]);
    const s = await draftFor(d.id);
    expect(s.perDiem).toBeNull();
    expect(amounts(s)).toEqual([["trip_pay", 500]]);
  });

  it("start today unless told otherwise, and go down to a terminal and a driver", async () => {
    const set = await ok(send(owner, "PUT", "/v1/settings/per-diem", { method: "per_day", dailyAmount: 80 }));
    expect(set).toMatchObject({ own: { startsOn: day(0) }, effective: { dailyAmount: 80 } });
    const terms = {
      method: "per_day",
      dailyAmount: 80,
      leavingShare: 50,
      returningShare: 50,
      startsOn: day(-30),
    };
    await ok(send(owner, "PUT", "/v1/settings/per-diem", terms));
    // Kept when a later change leaves it out.
    const { startsOn: _, ...rest } = terms;
    expect(await ok(send(owner, "PUT", "/v1/settings/per-diem", rest))).toMatchObject({
      own: { startsOn: day(-30) },
    });
    const d = await newDriver();
    await ok(send(owner, "PUT", `/v1/terminals/${terminalId}/per-diem`, { homeMiles: 40 }));
    expect(await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { dailyAmount: 60 }))).toMatchObject({
      own: { method: null, dailyAmount: 60 },
      effective: { method: "per_day", dailyAmount: 60, leavingShare: 50, homeMiles: 40 },
    });
    // Off for one driver, and on again: from today, not from the company's day.
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { method: "none" }));
    expect(await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, {}))).toMatchObject({
      effective: { method: "per_day", startsOn: day(0) },
    });
    await refused(
      send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { leavingShare: 50 }),
      400,
      "validation",
    );
    await refused(send(owner, "GET", "/v1/drivers/nope/per-diem"), 404, "not-found");
  });
});

describe("per day", () => {
  it("pays Monday to Friday with half days out and home, once, tax-free", async () => {
    const p = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, "pd-driver"));
    const d = await newDriver({ principalId: p[0]?.id });
    await tour(d.id, -6, -2, 1000);
    await runCount(t.db, { full: true }, 0);
    const days = await daysOf(d.id);
    expect(days.map((x) => [x.day, x.counts, x.needsReview])).toEqual([
      [day(-6), "leaving", false],
      [day(-5), "full", false],
      [day(-4), "full", false],
      [day(-3), "full", false],
      [day(-2), "returning", false],
    ]);
    expect(days[1]).toMatchObject({ jurisdiction: "TN" });
    // The driver sees their own days, and nobody else's.
    expect(await daysOf(d.id, driverH)).toHaveLength(5);
    const other = await newDriver();
    await refused(
      send(driverH, "GET", `/v1/drivers/${other.id}/days-away?from=${day(-9)}&to=${day(0)}`),
      404,
      "not-found",
    );
    await refused(
      correct(d.id, { from: day(-6), to: day(-6), counts: "full", reason: "x" }, driverH),
      403,
      "insufficient_scope",
    );

    const s = await draftFor(d.id);
    expect(amounts(s)).toEqual([
      ["trip_pay", 500],
      ["per_diem", 320],
    ]);
    expect(s).toMatchObject({ earnings: 820, perDiem: { taxFree: 320, overLimit: 0, daysToReview: [] } });
    const done = await ok(approve(s.id));
    expect(done).toMatchObject({ earnings: 820, perDiem: { taxFree: 320, overLimit: 0 } });
    expect((done.lines as Line[])[1]?.detail).toMatchObject({ method: "per_day", irsLimit: 320 });
    expect((await daysOf(d.id)).every((x) => x.settlementId === s.id)).toBe(true);
    await refused(correct(d.id, { from: day(-6), to: day(-6), counts: "full", reason: "x" }), 409, "settled");
    // A later count leaves paid days alone.
    await t.db.delete(position);
    await runCount(t.db, { full: true }, 0);
    expect(await daysOf(d.id)).toHaveLength(5);
    const pdf = await send(driverH, "GET", `/v1/settlements/${s.id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(
      Buffer.from(await pdf.arrayBuffer())
        .subarray(0, 4)
        .toString(),
    ).toBe("%PDF");

    // Not paid again on the next, and free again once reopened.
    const next = await draftFor(d.id, 0);
    expect(amounts(next)).toEqual([]);
    expect((await send(owner, "DELETE", `/v1/settlements/${next.id}`)).status).toBe(204);
    await ok(send(owner, "POST", `/v1/settlements/${s.id}/reopen`));
    expect((await daysOf(d.id)).every((x) => x.settlementId === null)).toBe(true);
  });

  it("waits for unclear days, takes corrections, and can be held over", async () => {
    const d = await newDriver();
    // Silent from the second day to the day before the last, moving on meanwhile.
    await tour(d.id, -6, -2, 1000, [at(-6, 20), at(-2, 8)]);
    await runCount(t.db, { full: true }, 0);
    const unclear = (await daysOf(d.id)).filter((x) => x.needsReview).map((x) => x.day);
    expect(unclear).toEqual([day(-5), day(-4), day(-3)]);
    const s = await draftFor(d.id);
    expect(s.perDiem).toMatchObject({ taxFree: 320, daysToReview: unclear });
    expect(await refused(approve(s.id), 409, "per-diem-review")).toMatchObject({ days: unclear });
    const hold = (held: boolean) =>
      ok(send(owner, "POST", `/v1/settlements/${s.id}/holds`, { itemKey: `per_diem:${d.id}`, held }));
    expect(amounts(await hold(true))).toEqual([["trip_pay", 500]]);
    await hold(false);
    await refused(correct(d.id, { from: day(-5), to: day(-5), counts: "none" }), 400, "validation");
    await ok(correct(d.id, { from: day(-5), to: day(-4), counts: "as_found" }));
    await ok(correct(d.id, { from: day(-3), to: day(-3), counts: "none", reason: "Flew home" }));
    // Confirming the week leaves who said what of a day, and why.
    const said = async () => (await daysOf(d.id)).find((x) => x.day === day(-3)) as Day & { correction: Rec };
    const before = await said();
    await ok(correct(d.id, { from: day(-6), to: day(-2), counts: "as_found" }));
    expect((await said()).correction).toEqual(before.correction);
    expect(before.correction).toMatchObject({ reason: "Flew home" });
    // A day the count never saw.
    await ok(
      correct(d.id, { from: day(-7), to: day(-7), counts: "leaving", reason: "Left the night before" }),
    );
    // The count goes on, and leaves what the office said.
    await runCount(t.db, { full: true }, 0);
    expect((await daysOf(d.id)).map((x) => x.counts)).toEqual([
      "leaving",
      "leaving",
      "full",
      "full",
      null,
      "returning",
    ]);
    // Three halves and two full days.
    expect(await ok(approve(s.id))).toMatchObject({ perDiem: { taxFree: 280 } });
  });

  it("pays what is over the IRS limit as taxable pay", async () => {
    const d = await newDriver();
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { dailyAmount: 100 }));
    await tour(d.id, -4, -2, 100);
    const s = await draftFor(d.id);
    expect(amounts(s)).toEqual([
      ["trip_pay", 50],
      ["per_diem", 160],
      ["per_diem_excess", 40],
    ]);
  });

  it("pays contractors none, but keeps their days for their taxes", async () => {
    const d = await newDriver({ classification: "owner_operator" });
    await tour(d.id, -4, -2, 100);
    const s = await draftFor(d.id);
    expect(s.perDiem).toBeNull();
    expect(amounts(s)).toEqual([["trip_pay", 50]]);
    expect(await daysOf(d.id)).toHaveLength(3);
    await ok(approve(s.id));
    // Still theirs to put right.
    await ok(correct(d.id, { from: day(-3), to: day(-3), counts: "none", reason: "Home" }));
    const year = day(-3).slice(0, 4);
    const pdf = await send(owner, "GET", `/v1/drivers/${d.id}/days-away/pdf?year=${year}`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    // Made an employee later: what is settled stays settled.
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { classification: "company" }));
    expect(amounts(await draftFor(d.id, 0))).toEqual([]);
  });

  it("says when there is no home to count from", async () => {
    const bare = await ok(
      send(owner, "POST", "/v1/terminals", {
        name: "Bare",
        timezone: ZONE,
        payRates: {
          loadedRatePerMile: 0.5,
          deadheadRatePerMile: 0.5,
          extraStopFee: 0,
          detentionRatePerHour: 0,
          freeDwellMinutes: 120,
          lateGraceMinutes: 60,
        },
      }),
      201,
    );
    const d = await newDriver({ terminalId: bare.id });
    await tour(d.id, -4, -2, 100);
    const s = await draftFor(d.id);
    expect(s.perDiem).toMatchObject({ homeMissing: true });
    expect(await refused(approve(s.id), 409, "per-diem-review")).toMatchObject({ homeMissing: true });
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { homeFacilityId: home }));
    await refused(
      send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { homeFacilityId: customerId }),
      400,
      "validation",
    );
    expect((await send(owner, "DELETE", `/v1/settlements/${s.id}`)).status).toBe(204);
    expect((await draftFor(d.id)).perDiem).toMatchObject({ homeMissing: false, taxFree: 160 });
  });
});

describe("per mile", () => {
  it("pays the miles of trips with a night away, taxable over the days' limit", async () => {
    const d = await newDriver();
    await ok(
      send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, {
        method: "per_mile",
        amountPerMile: 0.16,
        startsOn: day(-30),
      }),
    );
    const trip = await tour(d.id, -6, -2, 2500);
    const s = await draftFor(d.id);
    expect(amounts(s)).toEqual([
      ["trip_pay", 1250],
      ["per_diem", 360],
      ["per_diem_excess", 40],
    ]);
    const line = (s.lines as Line[])[1] as Line;
    expect(line.itemKey).toBeNull();
    expect(line.detail).toMatchObject({ method: "per_mile", miles: 2500, irsLimit: 360 });
    // It goes where its trip goes.
    const held = await ok(
      send(owner, "POST", `/v1/settlements/${s.id}/holds`, {
        itemKey: `trip:${trip.id}:${d.id}`,
        held: true,
      }),
    );
    expect(amounts(held)).toEqual([]);
    await ok(approve(s.id));
    expect((await daysOf(d.id)).every((x) => x.settlementId === null)).toBe(true);
    const next = await draftFor(d.id, 0);
    expect(next.perDiem).toMatchObject({ taxFree: 360, overLimit: 40 });
    await ok(approve(next.id));
    const rows = await t.db
      .select()
      .from(driverAwayDay)
      .where(and(eq(driverAwayDay.driverId, d.id), eq(driverAwayDay.settledMethod, "per_mile")));
    expect(rows).toHaveLength(5);
  });

  it("pays no per diem for miles that end at home the same day", async () => {
    const d = await newDriver();
    await ok(
      send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, {
        method: "per_mile",
        amountPerMile: 0.1,
        startsOn: day(-30),
      }),
    );
    await tour(d.id, -2, -2, 400);
    const s = await draftFor(d.id);
    expect(amounts(s)).toEqual([["trip_pay", 200]]);
    await ok(approve(s.id));
  });
});

describe("what the count makes of", () => {
  const count = (driverId: string, retentionDays = 0) =>
    t.db.transaction((tx) => countDays(tx, driverId, 35, retentionDays));
  const said = async (driverId: string) =>
    (await daysOf(driverId)).map((x) => `${x.day} ${x.counts}${x.needsReview ? " ?" : ""}`);
  const TOUR = [
    `${day(-6)} leaving`,
    `${day(-5)} full`,
    `${day(-4)} full`,
    `${day(-3)} full`,
    `${day(-2)} returning`,
  ];
  const seat = (truckId: string, driverId: string, from: number, to: number | null) =>
    t.db.insert(truckSeat).values({
      truckId,
      driverId,
      seatedAt: new Date(from),
      seatedBy: reporter,
      ...(to === null ? {} : { unseatedAt: new Date(to), unseatedBy: reporter }),
    });

  it("a trip dispatched and closed on paper after it was driven", async () => {
    const d = await newDriver();
    const trip = await tour(d.id, -6, -2, 1000);
    // As the server itself would have it: all of it written today.
    const now = new Date();
    await t.db
      .update(tripTable)
      .set({ createdAt: now, crewSince: now, dispatchedAt: now, startedAt: now, completedAt: now })
      .where(eq(tripTable.id, trip.id));
    await count(d.id);
    expect(await said(d.id)).toEqual(TOUR);
    const s = await draftFor(d.id, 0);
    expect(s.perDiem).toMatchObject({ taxFree: 320, daysToReview: [] });
  });

  it("the way home after the last delivery, unless somebody else had the truck", async () => {
    const [d, other] = [await newDriver(), await newDriver()];
    const trip = await tour(d.id, -6, -2, 1000);
    const delivered = new Date(at(-2, 4));
    await t.db
      .update(tripTable)
      .set({ deliveredAt: delivered, completedAt: delivered })
      .where(eq(tripTable.id, trip.id));
    await count(d.id);
    expect(await said(d.id)).toEqual(TOUR);
    const [row] = await t.db.select().from(tripTable).where(eq(tripTable.id, trip.id));
    await seat(row?.truckId as string, other.id, at(-2, 4.5), null);
    await count(d.id);
    expect((await said(d.id)).at(-1)).toBe(`${day(-2)} full ?`);
  });

  it("a local trip dispatched while its driver was still out", async () => {
    const d = await newDriver();
    await ok(
      send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, {
        method: "per_mile",
        amountPerMile: 0.1,
        startsOn: day(-30),
      }),
    );
    await tour(d.id, -6, -3, 1000);
    const local = await tour(d.id, -1, -1, 300);
    await t.db
      .update(tripTable)
      .set({ createdAt: new Date(at(-5, 9)), dispatchedAt: new Date(at(-5, 9)) })
      .where(eq(tripTable.id, local.id));
    const s = await draftFor(d.id);
    expect(s.perDiem).toMatchObject({ taxFree: 100, overLimit: 0, daysToReview: [] });
  });

  it("a driver taken off a trip on the road", async () => {
    const d = await newDriver();
    const other = await newDriver();
    const trip = await tour(d.id, -6, -2, 1000);
    const [plan] = await t.db.select().from(tripPlan).where(eq(tripPlan.tripId, trip.id));
    if (!plan) throw new Error("no plan");
    const changed = {
      ...plan,
      version: plan.version + 1,
      at: new Date(at(-4, 12)),
      plan: { ...plan.plan, drivers: plan.plan.drivers.map((x) => ({ ...x, id: other.id })) },
    };
    await t.db.insert(tripPlan).values(changed);
    await t.db.update(tripTable).set({ driverId: other.id }).where(eq(tripTable.id, trip.id));
    await count(d.id);
    await count(other.id);
    expect((await said(d.id)).slice(0, 2)).toEqual(TOUR.slice(0, 2));
    expect((await said(other.id)).slice(-2)).toEqual(TOUR.slice(-2));
  });

  it("a driver left signed in to a truck that stayed home", async () => {
    const d = await newDriver();
    await tour(d.id, -6, -2, 1000);
    const parked = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `PD-${++n}` }), 201);
    await seat(parked.id, d.id, at(-9, 8), null);
    await t.db.insert(position).values(
      Array.from({ length: 200 }, (_, i) => ({
        truckId: parked.id,
        recordedAt: new Date(at(-8, 0) + i * HOUR),
        ...HOME,
        source: "device" as const,
        reportedBy: reporter,
      })).filter((p) => p.recordedAt.getTime() < Date.now()),
    );
    await count(d.id);
    const days = await daysOf(d.id);
    expect(days.map((x) => x.day)).toEqual(TOUR.map((x) => x.slice(0, 10)));
    expect(days.every((x) => x.needsReview)).toBe(true);
  });

  it("a phone that reports with no truck", async () => {
    const d = await newDriver();
    const trip = await tour(d.id, -6, -2, 1000);
    const [row] = await t.db.select().from(tripTable).where(eq(tripTable.id, trip.id));
    await t.db
      .update(position)
      .set({ truckId: null, driverId: d.id, source: "driver" })
      .where(eq(position.truckId, row?.truckId as string));
    await count(d.id);
    expect(await said(d.id)).toEqual(TOUR);
  });

  it("days whose locations were deleted: it leaves them", async () => {
    const d = await newDriver();
    await tour(d.id, -6, -2, 1000);
    await count(d.id);
    await t.db.delete(position);
    await count(d.id, 5);
    expect(await said(d.id)).toEqual(TOUR);
  });

  it("days that are not over: nobody may correct them", async () => {
    const d = await newDriver();
    await refused(
      correct(d.id, { from: day(-1), to: day(0), counts: "full", reason: "Out" }),
      400,
      "validation",
    );
  });
});

describe("statements and terms", () => {
  it("close the days of those who settle through another", async () => {
    const boss = await newDriver();
    const hired = await newDriver({ settlesThroughDriverId: boss.id });
    await tour(hired.id, -6, -2, 1000);
    await runCount(t.db, { full: true }, 0);
    const s = await draftFor(boss.id);
    await ok(approve(s.id));
    const days = await t.db.select().from(driverAwayDay).where(eq(driverAwayDay.driverId, hired.id));
    expect(days).toHaveLength(5);
    expect(days.every((x) => x.settlementId === s.id && x.settledMethod === "none")).toBe(true);
    await ok(send(owner, "PATCH", `/v1/drivers/${hired.id}`, { settlesThroughDriverId: null }));
    expect(amounts(await draftFor(hired.id, 0))).toEqual([]);
  });

  it("free the days of a statement an older server reopened", async () => {
    const d = await newDriver();
    await tour(d.id, -6, -2, 1000);
    const s = await draftFor(d.id);
    await ok(approve(s.id));
    const kept = await t.db.select().from(driverAwayDay).where(eq(driverAwayDay.settlementId, s.id));
    await ok(send(owner, "POST", `/v1/settlements/${s.id}/reopen`));
    for (const k of kept)
      await t.db
        .update(driverAwayDay)
        .set({ settlementId: s.id, settledMethod: k.settledMethod })
        .where(and(eq(driverAwayDay.driverId, k.driverId), eq(driverAwayDay.day, k.day)));
    expect(await ok(send(owner, "GET", `/v1/settlements/${s.id}`))).toMatchObject({
      perDiem: { taxFree: 320 },
    });
    expect((await send(owner, "DELETE", `/v1/settlements/${s.id}`)).status).toBe(204);
    expect(await t.db.select().from(settlement).where(eq(settlement.id, s.id))).toEqual([]);
    expect((await daysOf(d.id)).every((x) => x.settlementId === null)).toBe(true);
  });

  it("don't let a change above leave a driver with no amount or first day", async () => {
    const terms = { method: "per_day", dailyAmount: 80, leavingShare: 50, returningShare: 50 };
    const d = await newDriver();
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { method: "per_day" }));
    const out = await refused(
      send(owner, "PUT", "/v1/settings/per-diem", { method: "none" }),
      400,
      "validation",
    );
    expect(out.detail).toContain("Driver ");
    // With an amount of their own the company may stop, and theirs goes on.
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { method: "per_day", dailyAmount: 70 }));
    await ok(send(owner, "PUT", "/v1/settings/per-diem", { method: "none" }));
    expect(await ok(send(owner, "GET", `/v1/drivers/${d.id}/per-diem`))).toMatchObject({
      effective: { method: "per_day", dailyAmount: 70, startsOn: day(-30) },
    });
    // On again: the limit on how far back holds, unchanged or not.
    await refused(
      send(owner, "PUT", "/v1/settings/per-diem", { ...terms, startsOn: day(-60) }),
      400,
      "validation",
    );
    await ok(send(owner, "PUT", "/v1/settings/per-diem", { ...terms, startsOn: day(-30) }));
  });
});

describe("the part of the year that was counted", () => {
  const known = async (driverId: string, from: string, to: string) =>
    (await ok(send(owner, "GET", `/v1/drivers/${driverId}/days-away?from=${from}&to=${to}`))).counted;
  const later = (days: number) => new Date(Date.now() + days * 24 * HOUR);

  it("starts as far back as days are counted, and has a gap while it was off", async () => {
    // Never on a trip: at home every day, and that is counted too.
    // The run goes on after the driver before, as in a company of many.
    const after = (await newDriver()).id;
    const d = await newDriver();
    await runCount(t.db, { full: true, after }, 0);
    expect(await known(d.id, day(-60), day(0))).toEqual([{ from: day(-35), to: day(-1) }]);
    // Hourly runs carry it on; only what was asked for is told.
    await runCount(t.db, { after }, 0, later(3));
    expect(await known(d.id, day(-10), day(30))).toEqual([{ from: day(-10), to: day(2) }]);
    // Off for two months, and on again.
    await runCount(t.db, { full: true, after }, 0, later(63));
    expect(await known(d.id, day(-60), day(70))).toEqual([
      { from: day(-35), to: day(2) },
      { from: day(28), to: day(62) },
    ]);
  });

  it("goes no farther back than there are locations, and needs a home place", async () => {
    const d = await newDriver();
    const count = (id: string, retentionDays: number) =>
      t.db.transaction((tx) => countDays(tx, id, 35, retentionDays));
    await count(d.id, 10);
    expect(await known(d.id, day(-60), day(0))).toEqual([{ from: day(-6), to: day(-1) }]);
    // Several at once leave one stretch.
    await Promise.all([count(d.id, 20), count(d.id, 0), count(d.id, 15)]);
    expect(await known(d.id, day(-60), day(0))).toEqual([{ from: day(-35), to: day(-1) }]);
    const bare = await ok(send(owner, "POST", "/v1/terminals", { name: "No place", timezone: ZONE }), 201);
    const lost = await newDriver({ terminalId: bare.id });
    await count(lost.id, 0);
    expect(await known(lost.id, day(-60), day(0))).toEqual([]);
  });

  it("keeps what a driver worked as on each day", async () => {
    const d = await newDriver();
    const count = () => t.db.transaction((tx) => countDays(tx, d.id, 35, 0));
    await tour(d.id, -6, -4, 100);
    await count();
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { classification: "owner_operator" }));
    await tour(d.id, -3, -2, 100);
    await count();
    const rows = await t.db.select().from(driverAwayDay).where(eq(driverAwayDay.driverId, d.id));
    expect(rows.sort((a, b) => a.day.localeCompare(b.day)).map((r) => r.classification)).toEqual([
      "company",
      "company",
      "company",
      "owner_operator",
      "owner_operator",
    ]);
  });
});

describe("the books", () => {
  it("keep per diem apart from wages", async () => {
    await ok(send(owner, "POST", "/v1/accounting/books", { startsOn: day(-60) }), 201);
    const d = await newDriver();
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { dailyAmount: 100 }));
    await tour(d.id, -4, -2, 100);
    await ok(approve((await draftFor(d.id)).id));
    const tb = (await ok(
      send(owner, "GET", `/v1/accounting/reports/trial-balance?asOf=${day(0)}&basis=accrual`),
    )) as unknown as { accounts: Array<{ number: string; debit: number; credit: number }> };
    const of = (number: string) => tb.accounts.find((a) => a.number === number);
    expect(of("5320")?.debit).toBeGreaterThanOrEqual(160);
  });
});

describe("where per diem comes from", () => {
  const company = (body: Record<string, unknown>) => send(owner, "PUT", "/v1/settings/per-diem", body);
  const base = {
    method: "per_day",
    dailyAmount: 80,
    leavingShare: 50,
    returningShare: 50,
    startsOn: day(-30),
  };
  afterAll(async () => {
    await ok(company({ ...base, funding: null, wagePercent: null, driversChoose: null }));
  });

  it("a lower rate: asks for the percent, and applies to trips dispatched from then on", async () => {
    const early = await newDriver();
    await ok(company({ ...base, funding: null, wagePercent: null, driversChoose: null }));
    await tour(early.id, -6, -2, 1000);
    await refused(company({ ...base, funding: "lower_rate" }), 400, "validation");
    expect(await ok(company({ ...base, funding: "lower_rate", wagePercent: 80 }))).toMatchObject({
      effective: { funding: "lower_rate", wagePercent: 80 },
    });
    // Left out, they stay.
    expect(await ok(company(base))).toMatchObject({ own: { funding: "lower_rate", wagePercent: 80 } });
    const late = await newDriver();
    const trip = await tour(late.id, -6, -2, 1000);
    expect((await ok(send(owner, "GET", `/v1/trips/${trip.id}`))).pay).toMatchObject([
      { wagePercent: 80, loaded: { amount: 400 }, total: 400 },
    ]);
    await runCount(t.db, { full: true }, 0);
    // Sent at the full rates while on per diem: both stay.
    expect(amounts(await draftFor(early.id))).toEqual([
      ["trip_pay", 500],
      ["per_diem", 320],
    ]);
    const s = await draftFor(late.id);
    expect(amounts(s)).toEqual([
      ["trip_pay", 400],
      ["per_diem", 320],
    ]);
    expect(s).toMatchObject({ earnings: 720, perDiem: { taxFree: 320, fromPay: 0 } });
  });

  it("a lower rate pays home days less, and a trip sent before per diem no per diem", async () => {
    const d = await newDriver();
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { method: "none" }));
    await tour(d.id, -6, -4, 1000);
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { startsOn: day(-30) }));
    await tour(d.id, -2, -2, 100);
    const s = await draftFor(d.id);
    expect(await daysOf(d.id)).toHaveLength(3);
    expect(amounts(s)).toEqual([
      ["trip_pay", 500],
      ["trip_pay", 40],
    ]);
    // Its days are closed with it.
    await ok(approve(s.id));
    expect((await daysOf(d.id)).every((x) => x.settlementId === s.id)).toBe(true);
  });

  it("gives the full rates back when a driver is no longer paid it", async () => {
    const [off, moved, kept] = [await newDriver(), await newDriver(), await newDriver()];
    const trips = [];
    for (const d of [off, moved, kept]) trips.push(await tour(d.id, -6, -2, 1000));
    await runCount(t.db, { full: true }, 0);
    const settled = await draftFor(kept.id);
    await ok(approve(settled.id));
    await ok(send(owner, "PUT", `/v1/drivers/${off.id}/per-diem`, { method: "none" }));
    expect(amounts(await draftFor(off.id))).toEqual([["trip_pay", 500]]);
    await ok(send(owner, "PATCH", `/v1/drivers/${moved.id}`, { classification: "owner_operator" }));
    expect(amounts(await draftFor(moved.id))).toEqual([["trip_pay", 500]]);
    // One on an approved statement stays as it was paid.
    await ok(send(owner, "PUT", `/v1/drivers/${kept.id}/per-diem`, { method: "none" }));
    expect((await ok(send(owner, "GET", `/v1/trips/${trips[2]?.id}`))).pay).toMatchObject([{ total: 400 }]);
  });

  it("out of a fixed total: only with the risk accepted, and the total stays", async () => {
    await refused(company({ ...base, funding: "from_total" }), 400, "validation");
    await ok(company({ ...base, funding: "from_total", acceptTaxRisk: true }));
    // Not asked again.
    await ok(company({ ...base, funding: "from_total" }));
    const d = await newDriver();
    await tour(d.id, -6, -2, 1000);
    await runCount(t.db, { full: true }, 0);
    const s = await draftFor(d.id);
    expect(amounts(s)).toEqual([
      ["trip_pay", 500],
      ["adjustment", -320],
      ["per_diem", 320],
    ]);
    expect(s).toMatchObject({
      earnings: 500,
      deductions: 0,
      netPay: 500,
      perDiem: { taxFree: 320, overLimit: 0, fromPay: 320 },
    });
    const done = await ok(approve(s.id));
    expect(done).toMatchObject({ earnings: 500, netPay: 500, perDiem: { taxFree: 320, fromPay: 320 } });
    expect((await send(owner, "GET", `/v1/settlements/${s.id}/pdf`)).status).toBe(200);
    const pl = await ok(send(owner, "GET", `/v1/settlements/${s.id}`));
    expect(
      (pl.lines as unknown as Rec[]).map((l) => String(l.description).replace(/TR-[\d-]+/, "TR-1")),
    ).toEqual(["Trip TR-1, Mileage (1,000 Loaded)", "Less per diem", "Per diem, 4 days at $80.00"]);
    expect((pl.lines as Line[])[1]?.detail).toEqual({ perDiemFromPay: true });
  });

  it("out of a fixed total: never more than the pay, nothing over the limit, and days wait for their trip", async () => {
    await ok(company({ ...base, dailyAmount: 100, funding: "from_total" }));
    const rich = await newDriver();
    await tour(rich.id, -6, -2, 1000);
    const poor = await newDriver();
    const trip = await tour(poor.id, -6, -2, 400);
    await runCount(t.db, { full: true }, 0);
    expect(amounts(await draftFor(rich.id))).toEqual([
      ["trip_pay", 500],
      ["adjustment", -320],
      ["per_diem", 320],
    ]);
    const s = await draftFor(poor.id);
    expect(amounts(s)).toEqual([
      ["trip_pay", 200],
      ["adjustment", -200],
      ["per_diem", 200],
    ]);
    const held = await ok(
      send(owner, "POST", `/v1/settlements/${s.id}/holds`, {
        itemKey: `trip:${trip.id}:${poor.id}`,
        held: true,
      }),
    );
    expect(amounts(held)).toEqual([]);
    await ok(approve(s.id));
    expect((await daysOf(poor.id)).every((x) => x.settlementId === null)).toBe(true);
  });

  const trip500 = (mark: string) => [["trip_pay", 500], ...(mark === "alone" ? [] : [["per_diem", 320]])];
  const lower = [
    ["trip_pay", 400],
    ["per_diem", 320],
  ];
  const read = async (id: string) => amounts(await ok(send(owner, "GET", `/v1/settlements/${id}`)));
  const off = (id: string) => ok(send(owner, "PUT", `/v1/drivers/${id}/per-diem`, { method: "none" }));

  it("a trip keeps the way it was sent, through any change and back", async () => {
    const top = { ...base, funding: null, wagePercent: null };
    const low = { ...base, funding: "lower_rate", wagePercent: 80 };
    const total = { ...base, funding: "from_total", wagePercent: null, acceptTaxRisk: true };
    const drafts: Array<[string, unknown[]]> = [];
    const fixed = [
      ["trip_pay", 500],
      ["adjustment", -320],
      ["per_diem", 320],
    ];
    for (const [terms, want] of [
      [top, trip500("on top")],
      [low, lower],
      [total, fixed],
    ] as const) {
      await ok(company(terms));
      const d = await newDriver();
      await tour(d.id, -6, -2, 1000);
      drafts.push([(await draftFor(d.id)).id, want]);
    }
    for (const terms of [low, { ...low, wagePercent: 70 }, top, total, low]) {
      await ok(company(terms));
      for (const [id, want] of drafts) expect(await read(id)).toEqual(want);
    }
  });

  it("switched off by mistake and on again leaves a lower-rate trip as it was", async () => {
    const d = await newDriver();
    await tour(d.id, -6, -2, 1000);
    const s = await draftFor(d.id);
    await off(d.id);
    expect(await read(s.id)).toEqual(trip500("alone"));
    // From today: the trip's days are before that, and still go with its rate.
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, {}));
    expect(await read(s.id)).toEqual(lower);
  });

  it("a statement reopened after per diem ended pays the full rates", async () => {
    const d = await newDriver();
    await tour(d.id, -6, -2, 1000);
    const s = await draftFor(d.id);
    await ok(approve(s.id));
    await ok(company({ method: "none", funding: null, wagePercent: null }));
    expect(await read(s.id)).toEqual(lower);
    await ok(send(owner, "POST", `/v1/settlements/${s.id}/reopen`));
    expect(await read(s.id)).toEqual(trip500("alone"));
    await ok(company({ ...base, funding: "lower_rate", wagePercent: 80 }));
  });

  // docs/design/minimum-pay.md, MP9.
  it("a minimum is compared with the full rates, and never fills in what per diem took", async () => {
    const total = { ...base, funding: "from_total", wagePercent: null, acceptTaxRisk: true };
    const low = { ...base, funding: "lower_rate", wagePercent: 80 };
    const guaranteed = async (amount: number) => {
      const d = await newDriver();
      await ok(
        send(owner, "PUT", `/v1/drivers/${d.id}/minimum-pay`, { basis: "pay", amount, startsOn: day(-30) }),
      );
      return d;
    };
    const missed = (id: string) =>
      ok(send(owner, "PATCH", `/v1/settlements/${id}`, { minimumPayDaysMissed: 0 }));
    for (const [terms, wages] of [
      [low, [["trip_pay", 400]]],
      [
        total,
        [
          ["trip_pay", 500],
          ["adjustment", -320],
        ],
      ],
    ] as const) {
      await ok(company(terms));
      const [met, short] = [await guaranteed(500), await guaranteed(900)];
      for (const d of [met, short]) await tour(d.id, -6, -2, 1000);
      expect(amounts(await draftFor(met.id))).toEqual([...wages, ["per_diem", 320]]);
      const s = await missed((await draftFor(short.id)).id);
      expect(s.minimumPay).toMatchObject({ minimum: 900, counted: 500, topUp: 400 });
      expect(amounts(s)).toEqual([...wages, ["per_diem", 320], ["minimum_pay", 400]]);
      await ok(approve(s.id));
    }
    // Paid late, a trip gives back at the full rates too: 500 made up, not 400.
    await ok(company(low));
    const d = await guaranteed(500);
    const late = await tour(d.id, -13, -9, 1000);
    const first = await draftFor(d.id, -8);
    await ok(
      send(owner, "POST", `/v1/settlements/${first.id}/holds`, {
        itemKey: `trip:${late.id}:${d.id}`,
        held: true,
      }),
    );
    await missed(first.id);
    expect(await ok(approve(first.id))).toMatchObject({ netPay: 500 });
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/minimum-pay`, { basis: "none" }));
    const second = amounts(await draftFor(d.id));
    expect(second).toEqual([...lower, ["minimum_pay_credit", -500]]);
  });

  it("a driver who now settles through another gets the full rates there", async () => {
    const [d, boss] = [await newDriver(), await newDriver({ classification: "owner_operator" })];
    await tour(d.id, -6, -2, 1000);
    await ok(send(owner, "PATCH", `/v1/drivers/${d.id}`, { settlesThroughDriverId: boss.id }));
    expect(amounts(await draftFor(boss.id))).toEqual(trip500("alone"));
  });

  it("a trip sent before the choice existed keeps its per diem on top", async () => {
    await ok(company({ ...base, funding: null, wagePercent: null }));
    const d = await newDriver();
    const trip = await tour(d.id, -6, -2, 1000);
    await t.db
      .update(tripPaySnapshot)
      .set({ perDiemFunding: null })
      .where(eq(tripPaySnapshot.tripId, trip.id));
    await ok(company({ ...base, funding: "lower_rate", wagePercent: 80 }));
    expect(amounts(await draftFor(d.id))).toEqual(trip500("on top"));
  });

  it("by the mile, closes the days of a trip sent at full rates, and pays the rest its way", async () => {
    const miles = { method: "per_mile", amountPerMile: 0.1, startsOn: day(-30) };
    await ok(company({ ...miles, funding: "lower_rate", wagePercent: 80 }));
    const d = await newDriver();
    await off(d.id);
    await tour(d.id, -6, -2, 1000);
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { startsOn: day(-30) }));
    const s = await draftFor(d.id);
    expect(amounts(s)).toEqual(trip500("alone"));
    await ok(approve(s.id));
    expect((await daysOf(d.id)).every((x) => x.settlementId === s.id)).toBe(true);
    const low = await newDriver();
    await tour(low.id, -6, -2, 1000);
    await ok(company({ ...miles, funding: "from_total", wagePercent: null, acceptTaxRisk: true }));
    const total = await newDriver();
    await tour(total.id, -6, -2, 1000);
    expect(amounts(await draftFor(low.id))).toEqual([
      ["trip_pay", 400],
      ["per_diem", 100],
    ]);
    expect(await draftFor(total.id)).toMatchObject({
      earnings: 500,
      perDiem: { taxFree: 100, fromPay: 100 },
    });
    await ok(company({ ...base, amountPerMile: null, funding: "lower_rate", wagePercent: 80 }));
  });

  it("a lower-rate trip that ends after the period: its days wait for its pay, and then go with it", async () => {
    const [stays, leaves] = [await newDriver(), await newDriver()];
    for (const d of [stays, leaves]) {
      await tour(d.id, -6, -2, 1000);
      const first = await draftFor(d.id, -4);
      expect(amounts(first)).toEqual([]);
      expect((first.perDiem as Rec).daysWaiting).toEqual([day(-6), day(-5), day(-4)]);
      await ok(approve(first.id));
      expect((await daysOf(d.id)).every((x) => x.settlementId === null)).toBe(true);
    }
    await off(leaves.id);
    const next = (id: string) =>
      ok(
        send(owner, "POST", "/v1/settlements", { driverId: id, periodStart: day(-3), periodEnd: day(-1) }),
        201,
      );
    expect(amounts(await next(stays.id))).toEqual(lower);
    expect(amounts(await next(leaves.id))).toEqual(trip500("alone"));
  });

  it("a statement approved while a driver is off leaves the days of a trip still to be paid", async () => {
    const d = await newDriver();
    await tour(d.id, -6, -2, 1000);
    await runCount(t.db, { full: true }, 0);
    await off(d.id);
    await ok(approve((await draftFor(d.id, -4)).id));
    expect((await daysOf(d.id)).every((x) => x.settlementId === null)).toBe(true);
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, {}));
    const s = await ok(
      send(owner, "POST", "/v1/settlements", { driverId: d.id, periodStart: day(-3), periodEnd: day(-1) }),
      201,
    );
    expect(amounts(s)).toEqual(lower);
  });

  it("a day that names no trip goes the way of the trip before it", async () => {
    await ok(company({ ...base, funding: null, wagePercent: null }));
    const d = await newDriver();
    await tour(d.id, -6, -2, 1000);
    const s = await draftFor(d.id);
    await t.db
      .update(driverAwayDay)
      .set({ tripId: null })
      .where(and(eq(driverAwayDay.driverId, d.id), eq(driverAwayDay.day, day(-2))));
    await ok(company({ ...base, funding: "from_total", wagePercent: null, acceptTaxRisk: true }));
    expect(await read(s.id)).toEqual(trip500("on top"));
    await ok(company({ ...base, funding: "lower_rate", wagePercent: 80 }));
    expect(await read(s.id)).toEqual(trip500("on top"));
  });

  it("a trip settled at the full rates stays so, with no per diem after", async () => {
    const d = await newDriver();
    const trip = await tour(d.id, -6, -2, 1000);
    await runCount(t.db, { full: true }, 0);
    await off(d.id);
    const s = await draftFor(d.id);
    await ok(approve(s.id));
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { startsOn: day(-30) }));
    expect((await ok(send(owner, "GET", `/v1/trips/${trip.id}`))).pay).toMatchObject([
      { total: 500, wagePercent: null },
    ]);
    await t.db
      .update(driverAwayDay)
      .set({ settlementId: null, settledMethod: null })
      .where(eq(driverAwayDay.driverId, d.id));
    const later = await ok(
      send(owner, "POST", "/v1/settlements", { driverId: d.id, periodStart: day(0), periodEnd: day(0) }),
      201,
    );
    expect(amounts(later)).toEqual([]);
  });

  it("lists every day on the PDF of a statement with trips sent two ways, and approves only what was seen", async () => {
    await ok(company({ ...base, funding: null, wagePercent: null }));
    const d = await newDriver();
    await tour(d.id, -6, -5, 1000);
    await ok(company({ ...base, funding: "from_total", wagePercent: null, acceptTaxRisk: true }));
    await tour(d.id, -3, -2, 1000);
    const s = await draftFor(d.id);
    expect(amounts(s)).toEqual([
      ["trip_pay", 500],
      ["trip_pay", 500],
      ["adjustment", -80],
      ["per_diem", 80],
      ["per_diem", 80],
    ]);
    const saw = (perDiemTaxFree: number) =>
      send(owner, "POST", `/v1/settlements/${s.id}/approve`, { netPay: 1080, perDiemTaxFree });
    await refused(saw(80), 409, "settlement-changed");
    await ok(saw(160));
    const res = await send(owner, "GET", `/v1/settlements/${s.id}/pdf`);
    const text = textOf(new Uint8Array(await res.arrayBuffer()));
    const us = (d: string) => `${d.slice(5, 7)}/${d.slice(8)}/${d.slice(0, 4)}`;
    const table = text.slice(text.indexOf("Days away"));
    const found = [-6, -5, -3, -2].map((o) => table.indexOf(us(day(o))));
    expect(
      found.every((x, i) => x > (found[i - 1] ?? -1)),
      table,
    ).toBe(true);
    await ok(company({ ...base, funding: "lower_rate", wagePercent: 80 }));
  });

  it("a day the office adds goes with the trip the driver was on", async () => {
    await ok(company({ ...base, funding: null, wagePercent: null }));
    const d = await newDriver();
    const trip = await tour(d.id, -6, -2, 1000);
    const s = await draftFor(d.id);
    await t.db.delete(driverAwayDay).where(eq(driverAwayDay.driverId, d.id));
    await ok(correct(d.id, { from: day(-5), to: day(-3), counts: "full", reason: "Logbook" }));
    const [row] = await t.db.select().from(driverAwayDay).where(eq(driverAwayDay.driverId, d.id));
    expect(row?.tripId).toBe(trip.id);
    await ok(company({ ...base, funding: "from_total", wagePercent: null, acceptTaxRisk: true }));
    expect(await read(s.id)).toEqual([
      ["trip_pay", 500],
      ["per_diem", 240],
    ]);
    await ok(company({ ...base, funding: "lower_rate", wagePercent: 80 }));
  });

  it("a trip sent before the choice existed, to a driver not on per diem, earns none beside a lower rate", async () => {
    const d = await newDriver();
    await off(d.id);
    const trip = await tour(d.id, -6, -2, 1000);
    await t.db
      .update(tripPaySnapshot)
      .set({ perDiemFunding: null })
      .where(eq(tripPaySnapshot.tripId, trip.id));
    await ok(send(owner, "PUT", `/v1/drivers/${d.id}/per-diem`, { startsOn: day(-5) }));
    expect(amounts(await draftFor(d.id))).toEqual(trip500("alone"));
  });

  it("a trip cancelled on the way pays the lower rate, whichever statement its last day is on", async () => {
    const d = await newDriver();
    const trip = await tour(d.id, -6, -2, 1000);
    await runCount(t.db, { full: true }, 0);
    await t.db
      .update(tripTable)
      .set({
        startedAt: null,
        deliveredAt: null,
        completedAt: null,
        cancelledAt: new Date(at(-3, 12)),
        cancelledBy: reporter,
        cancelReason: "other",
        cancelNote: "Released",
        completedBy: null,
      })
      .where(eq(tripTable.id, trip.id));
    const [pay] = (await ok(send(owner, "GET", `/v1/trips/${trip.id}`))).pay as Rec[];
    expect(pay?.wagePercent).toBe(80);
    const first = await draftFor(d.id, -3);
    expect((first.lines as Line[]).filter((l) => l.kind === "per_diem").map((l) => l.amount)).toEqual([280]);
    await ok(approve(first.id));
    const next = await ok(
      send(owner, "POST", "/v1/settlements", { driverId: d.id, periodStart: day(-2), periodEnd: day(-1) }),
      201,
    );
    // Where they went after it is for the office to say.
    expect((next.perDiem as Rec).daysToReview).toEqual([day(-2)]);
    await ok(correct(d.id, { from: day(-2), to: day(-2), counts: "returning", reason: "Came home" }));
    expect(await read(next.id)).toEqual([["per_diem", 40]]);
  });

  it("ending the choice keeps the first day of those paid already, at a terminal without it too", async () => {
    await ok(company({ ...base, funding: null, wagePercent: null, driversChoose: null }));
    const exempt = await ok(
      send(owner, "POST", "/v1/terminals", { name: "Exempt", timezone: ZONE, facilityId: home }),
      201,
    );
    await ok(send(owner, "PUT", `/v1/terminals/${exempt.id}/per-diem`, { driversChoose: false }));
    const early = await newDriver();
    await ok(send(owner, "PUT", `/v1/drivers/${early.id}/per-diem`, { joined: true }));
    await ok(company({ ...base, funding: null, wagePercent: null, driversChoose: true }));
    const there = await newDriver({ terminalId: exempt.id });
    const never = await newDriver();
    const startOf = async (d: Rec) =>
      ((await ok(send(owner, "GET", `/v1/drivers/${d.id}/per-diem`))).effective as Rec).startsOn;
    for (const startsOn of [day(-30), day(-1)]) {
      await ok(company({ ...base, startsOn, driversChoose: false }));
      expect([await startOf(there), await startOf(early)]).toEqual([day(-30), day(-30)]);
      expect(await startOf(never)).toBe(startsOn === day(-1) ? day(-1) : day(0));
      await ok(company({ ...base, driversChoose: true }));
    }
    await ok(company({ ...base, funding: "lower_rate", wagePercent: 80, driversChoose: null }));
  });

  it("drivers choose: nobody until they join, and from the day they do", async () => {
    await ok(company({ ...base, funding: "lower_rate", wagePercent: 80, driversChoose: true }));
    const [out, joined] = [await newDriver(), await newDriver()];
    expect(await ok(send(owner, "GET", `/v1/drivers/${out.id}/per-diem`))).toMatchObject({
      effective: { method: "none", driversChoose: true },
    });
    expect(await ok(send(owner, "PUT", `/v1/drivers/${joined.id}/per-diem`, { joined: true }))).toMatchObject(
      {
        own: { joined: true, startsOn: day(0) },
        effective: { method: "per_day" },
      },
    );
    await ok(send(owner, "PUT", `/v1/drivers/${joined.id}/per-diem`, { joined: true, startsOn: day(-30) }));
    for (const d of [out, joined]) await tour(d.id, -6, -2, 1000);
    await runCount(t.db, { full: true }, 0);
    expect(amounts(await draftFor(out.id))).toEqual([["trip_pay", 500]]);
    expect(amounts(await draftFor(joined.id))).toEqual([
      ["trip_pay", 400],
      ["per_diem", 320],
    ]);
    // Company and terminal only.
    await refused(
      send(owner, "PUT", `/v1/drivers/${out.id}/per-diem`, { funding: "on_top" }),
      400,
      "validation",
    );
    await refused(company({ ...base, joined: true }), 400, "validation");
    // For everyone from now on, and not for days before.
    expect(
      await ok(company({ ...base, funding: "lower_rate", wagePercent: 80, driversChoose: false })),
    ).toMatchObject({ own: { startsOn: day(0) } });
    expect(await ok(send(owner, "GET", `/v1/drivers/${joined.id}/per-diem`))).toMatchObject({
      effective: { startsOn: day(-30) },
    });
  });
});
