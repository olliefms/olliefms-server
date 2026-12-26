import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { load, loadStop, principal, trip, tripStop } from "../../src/db/schema/index.js";
import { listLoads } from "../../src/loads/store.js";
import { listTrips } from "../../src/trips/store.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// GET /v1/trips and GET /v1/loads: the time window, order, text search and
// several statuses at once.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const MIN = 60_000;
const DAY = 86_400_000;

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let driverUser: H;
let tripsOnly: H; // trips:read, no stops
let loadsOnly: H; // loads:read, no trips
let selfNoStops: H; // trips:read:self, no stops
let customerId: string;
let dallas: string;
let macon: string;
let dan: Rec;
let n = 0;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "lf-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "lf-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "lf-owner")).headers;
  tripsOnly = (await accessTokenFor(t, "lf-owner", [SCOPE.tripsRead])).headers;
  loadsOnly = (await accessTokenFor(t, "lf-owner", [SCOPE.loadsRead])).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Acme Paper" }), 201)).id;
  const place = async (name: string, city: string, state: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city, state },
          lat: 33,
          lng: -90,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  dallas = await place("Lone Star Mill", "Dallas", "TX");
  macon = await place("Peach Depot", "Macon", "GA");
  const [me] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, "lf-driver"));
  dan = await ok(send(owner, "POST", "/v1/drivers", { name: "Dan Quill", principalId: me?.id }), 201);
  driverUser = (await accessTokenFor(t, "lf-driver")).headers;
  selfNoStops = (await accessTokenFor(t, "lf-driver", [SCOPE.tripsReadSelf])).headers;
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
  return (await r.json()) as Rec;
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  const body = (await r.json()) as { type: string; requiredScope?: string };
  expect(body.type).toBe(`${PROBLEM}${slug}`);
  return body;
}

const list = async (h: H, path: "trips" | "loads", query: Record<string, string> = {}) =>
  (await ok(send(h, "GET", `/v1/${path}?${new URLSearchParams({ limit: "200", ...query })}`))).items as Rec[];
const ids = async (...args: Parameters<typeof list>) => (await list(...args)).map((r) => r.id);

const at = (ms: number) => new Date(ms).toISOString();
const stopIds = (r: Rec) => (r.stops as Rec[]).map((s) => s.id);

// A load from Dallas to Macon with a pickup and a delivery time.
async function newLoad(pickup: number, delivery: number, extra: Record<string, unknown> = {}) {
  return ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: dallas, appointmentStart: at(pickup) },
        { type: "delivery", facilityId: macon, appointmentStart: at(delivery) },
      ],
      ...extra,
    }),
    201,
  );
}

async function tripFor(l: Rec, driverId?: string, extra: Record<string, unknown> = {}) {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `LF${n}K` }), 201);
  const driver = driverId ?? (await ok(send(owner, "POST", "/v1/drivers", { name: `Relief ${n}` }), 201)).id;
  return ok(
    send(owner, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId: driver,
      stops: stopIds(l).map((loadStopId) => ({ loadStopId })),
      ...extra,
    }),
    201,
  );
}

const setStop = (id: string | undefined, values: Partial<typeof tripStop.$inferInsert>) =>
  t.db
    .update(tripStop)
    .set(values)
    .where(eq(tripStop.id, id as string));
const dispatch = (tr: Rec) => ok(send(owner, "PUT", `/v1/trips/${tr.id}/dispatch`));

describe("the time window", () => {
  it("keeps a day's trips and loads: whole span, from included, to not", async () => {
    // Years away from every other test's times.
    const day = Date.parse("2031-03-10T06:00:00Z");
    const l = await newLoad(day - DAY, day + DAY, { loadNumber: "SPAN-1" });
    const tr = await tripFor(l);
    const has = async (from?: number, to?: number) => {
      const q = {
        ...(from === undefined ? {} : { from: at(from) }),
        ...(to === undefined ? {} : { to: at(to) }),
      };
      const answers = [
        (await ids(owner, "trips", q)).includes(tr.id),
        (await ids(owner, "loads", q)).includes(l.id),
      ];
      expect(answers[0]).toBe(answers[1]);
      return answers[0];
    };
    expect(await has(day, day + DAY / 2)).toBe(true); // between its stops
    expect(await has(day + DAY, day + 2 * DAY)).toBe(true); // from is included
    expect(await has(day + DAY + 1, day + 2 * DAY)).toBe(false);
    expect(await has(day - 2 * DAY, day - DAY)).toBe(false); // to is not
    expect(await has(day - 2 * DAY, day - DAY + 1)).toBe(true);
    expect(await has(day + DAY)).toBe(true);
    expect(await has(day + DAY + 1)).toBe(false);
    expect(await has(undefined, day - DAY)).toBe(false);
    expect(await has(undefined, day - DAY + 1)).toBe(true);
    // The appointment moves on the load; the trip's span follows.
    await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}/stops/${stopIds(l)[1]}`, {
        appointmentStart: at(day + 3 * DAY),
      }),
    );
    expect(await has(day + 2 * DAY, day + 4 * DAY)).toBe(true);
  });

  it("leaves out trips and loads with no times, whatever the window", async () => {
    const l = await ok(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: [
          { type: "pickup", facilityId: dallas },
          { type: "delivery", facilityId: macon },
        ],
      }),
      201,
    );
    const tr = await tripFor(l);
    const bare = await ok(send(owner, "POST", "/v1/trips", {}), 201);
    for (const q of [{ from: at(0) }, { to: at(Date.now() + 9000 * DAY) }] as Record<string, string>[]) {
      const found = await ids(owner, "trips", q);
      expect(found).not.toContain(tr.id);
      expect(found).not.toContain(bare.id);
      expect(await ids(owner, "loads", q)).not.toContain(l.id);
    }
    expect(await ids(owner, "trips")).toEqual(expect.arrayContaining([tr.id, bare.id]));
  });

  it("shows a late trip on the day it was due, today, and the day it will come", async () => {
    const now = Date.now();
    const l = await newLoad(now - 3 * DAY, now - 2 * DAY);
    const tr = await tripFor(l);
    const today = { from: at(now - 60 * MIN), to: at(now + 60 * MIN) };
    const inTwoDays = { from: at(now + 2 * DAY), to: at(now + 3 * DAY) };
    const due = { from: at(now - 3 * DAY - MIN), to: at(now - 3 * DAY + MIN) };
    // Not sent yet: only where its appointments are.
    expect(await ids(owner, "trips", today)).not.toContain(tr.id);
    await dispatch(tr);
    expect(await ids(owner, "trips", today)).toContain(tr.id);
    expect(await ids(owner, "trips", due)).toContain(tr.id);
    expect(await ids(owner, "trips", inTwoDays)).not.toContain(tr.id);
    // A trip under way lasts until now, not to the end of a window yet to come.
    expect(await ids(owner, "trips", { from: at(now + 60 * MIN) })).not.toContain(tr.id);
    const [, delivery] = stopIds(tr);
    await ok(
      send(owner, "PATCH", `/v1/trips/${tr.id}/stops/${delivery}`, { eta: at(now + 2 * DAY + 60 * MIN) }),
    );
    expect(await ids(owner, "trips", inTwoDays)).toContain(tr.id);
    expect(await ids(owner, "loads", inTwoDays)).toContain(l.id);
    // A load shows no ETA, so without the trips' stops one never decides a match.
    expect(await ids(loadsOnly, "loads", inTwoDays)).not.toContain(l.id);
    // Nor does its trip's dispatch: the load is under way once a stop is reached.
    expect(await ids(loadsOnly, "loads", today)).not.toContain(l.id);
    await ok(
      send(owner, "PATCH", `/v1/trips/${tr.id}/stops/${stopIds(tr)[0]}`, {
        actualArrival: at(now - 2 * 60 * MIN),
      }),
    );
    expect(await ids(loadsOnly, "loads", today)).toContain(l.id);
  });

  it("shows a truck on its way to tomorrow's pickup on today's list", async () => {
    const now = Date.now();
    const tr = await tripFor(await newLoad(now + DAY, now + 2 * DAY));
    const today = { from: at(now - 60 * MIN), to: at(now + 60 * MIN) };
    expect(await ids(owner, "trips", today)).not.toContain(tr.id);
    await dispatch(tr);
    expect(await ids(owner, "trips", today)).toContain(tr.id);
    expect(await ids(owner, "trips", { to: today.to })).toContain(tr.id);
    expect(await ids(owner, "trips", { to: today.from })).not.toContain(tr.id);
  });

  it("lets a delivered load go from today's list, a stop skipped or not", async () => {
    const now = Date.now();
    const l = await newLoad(now - 5 * DAY, now - 4 * DAY);
    const tr = await tripFor(l);
    await dispatch(tr);
    const [pickup, delivery] = stopIds(tr);
    const stop = (id: string | undefined, body: unknown) =>
      ok(send(owner, "PATCH", `/v1/trips/${tr.id}/stops/${id}`, body));
    await stop(pickup, { skipped: true });
    await stop(delivery, { actualArrival: at(now - 3 * DAY) });
    const today = { from: at(now - 60 * MIN), to: at(now + 60 * MIN) };
    expect(await ids(owner, "loads", today)).toContain(l.id);
    await stop(delivery, { actualDeparture: at(now - 3 * DAY + 60 * MIN) });
    expect(await ids(owner, "loads", today)).not.toContain(l.id);
    expect(await ids(owner, "trips", today)).not.toContain(tr.id);
  });

  it("finds what working out every span finds, near and far, on both lists", async () => {
    // A seeded generator, so a failure repeats.
    let seed = 20261222;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const chance = (p: number) => rand() < p;
    const now = Date.now();
    const hours = (h: number) => new Date(now + Math.round(h * 60) * MIN);
    for (let i = 0; i < 40; i += 1) {
      const start = i % 2 ? rand() * 300 - 150 : rand() * 9000 - 9000;
      const l = await newLoad(now, now + DAY);
      const tr = i % 5 === 4 ? null : await tripFor(l);
      const planned = [start, start + rand() * 90].map((h) => ({
        start: chance(0.8) ? hours(h) : null,
        end: chance(0.5) ? hours(h + rand() * 10) : null,
      }));
      for (const [k, id] of stopIds(l).entries()) {
        const p = planned[k];
        await t.db
          .update(loadStop)
          .set({
            appointmentKind: p?.start ? "appointment" : "to_schedule",
            appointmentStart: p?.start ?? null,
            appointmentEnd: p?.start ? (p.end ?? null) : null,
          })
          .where(eq(loadStop.id, id));
      }
      if (!tr) continue;
      const state = Math.floor(rand() * 5); // planned, dispatched, at a stop, in transit, delivered
      const actor = (await t.db.select({ id: principal.id }).from(principal).limit(1))[0]?.id as string;
      for (const [k, id] of stopIds(tr).entries()) {
        const arrival = start + 100 * k + rand() * 20;
        const arrived = state === 4 || (state >= 2 && k === 0);
        const departed = state === 4 || (state === 3 && k === 0);
        await setStop(id, {
          eta: chance(0.5) ? hours(arrival + rand() * 30) : null,
          actualArrival: arrived ? hours(arrival) : null,
          arrivalSource: arrived ? "manual" : null,
          actualDeparture: departed ? hours(arrival + 3) : null,
          departureSource: departed ? "manual" : null,
          skippedAt: !arrived && chance(0.15) ? new Date() : null,
        });
      }
      const sent = state >= 1;
      const gone = state <= 2 && chance(0.2);
      await t.db
        .update(trip)
        .set({
          dispatchedAt: sent ? hours(start) : null,
          dispatchedBy: sent ? actor : null,
          startedAt: state >= 3 ? hours(start + 23) : null,
          deliveredAt: state === 4 ? hours(start + 123) : null,
          cancelledAt: gone ? new Date() : null,
          cancelledBy: gone ? actor : null,
          cancelReason: gone ? "weather" : null,
        })
        .where(eq(trip.id, tr.id));
    }

    type Times = {
      arrival: Date | null;
      departure: Date | null;
      eta: Date | null;
      start: Date | null;
      end: Date | null;
    };
    const spanOf = (stops: Times[], etas: boolean): [number, number] | null => {
      const nums = (...v: (Date | null)[]) => v.filter((d): d is Date => d !== null).map((d) => d.getTime());
      const starts: number[] = [];
      const ends: number[] = [];
      for (const s of stops) {
        const all = s.departure
          ? nums(s.arrival, s.departure)
          : s.arrival
            ? [s.arrival.getTime(), Math.max(...nums(s.arrival, s.start))]
            : nums(etas ? s.eta : null, s.start, s.end);
        if (!all.length) continue;
        starts.push(Math.min(...all));
        ends.push(Math.max(...all));
      }
      return starts.length ? [Math.min(...starts), Math.max(...ends)] : null;
    };
    const all = await t.db
      .select({ ts: tripStop, ls: loadStop, tripId: trip.id, status: trip.status })
      .from(trip)
      .innerJoin(tripStop, eq(tripStop.tripId, trip.id))
      .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId));
    const timesOf = (
      r: Pick<(typeof all)[number], "ls"> & { ts: typeof tripStop.$inferSelect | null },
    ): Times => ({
      arrival: r.ts?.actualArrival ?? null,
      departure: r.ts?.actualDeparture ?? null,
      eta: r.ts?.eta ?? null,
      start: r.ls.appointmentStart,
      end: r.ls.appointmentEnd,
    });
    const trips = await t.db.select({ id: trip.id, status: trip.status }).from(trip).orderBy(asc(trip.id));
    const tripSpans = trips.map((x) => ({
      id: x.id,
      span: spanOf(all.filter((r) => r.tripId === x.id && r.ts.skippedAt === null).map(timesOf), true),
      underWay: x.status === "dispatched" || x.status === "in_transit",
    }));
    const loads = await t.db.select({ id: load.id }).from(load).orderBy(asc(load.id));
    const planned = await t.db.select().from(loadStop);
    const loadSpans = (etas: boolean) =>
      loads.map((x) => {
        const stops = planned
          .filter((ls) => ls.loadId === x.id)
          .map((ls) => {
            const live = all.find(
              (r) => r.ls.id === ls.id && r.status !== "cancelled" && r.ts.skippedAt === null,
            );
            return { ...timesOf({ ls, ts: live?.ts ?? null }), delivery: ls.type === "delivery" };
          });
        return {
          id: x.id,
          span: spanOf(stops, etas),
          underWay: stops.some((s) => s.arrival) && stops.some((s) => s.delivery && !s.departure),
        };
      });
    const expected = (
      rows: { id: string; span: [number, number] | null; underWay: boolean }[],
      from: number | undefined,
      to: number | undefined,
    ) =>
      rows
        .filter(({ span, underWay }) => {
          if (!span) return false;
          const start = underWay ? Math.min(span[0], now) : span[0];
          const end = underWay ? Math.max(span[1], now) : span[1];
          return (to === undefined || start < to) && (from === undefined || end >= from);
        })
        .map((r) => r.id);

    let matched = 0;
    for (let i = 0; i < 60; i += 1) {
      const from = now + (i % 2 ? rand() * 20 - 10 : rand() * 400 - 390) * DAY;
      const to = from + (0.2 + rand() * 8) * DAY;
      const window =
        i % 10 === 8
          ? { from: new Date(from) }
          : i % 10 === 9
            ? { to: new Date(to) }
            : { from: new Date(from), to: new Date(to) };
      const [f, u] = [window.from?.getTime(), window.to?.getTime()];
      const got = (await listTrips(t.db, { limit: 500, window })).rows.map((r) => r.id);
      expect(got, `trips ${JSON.stringify(window)}`).toEqual(expected(tripSpans, f, u));
      matched += got.length;
      for (const etas of [true, false]) {
        const { rows: found } = await listLoads(t.db, { limit: 500, window: { ...window, etas } });
        expect(
          found.map((r) => r.id),
          `loads ${etas} ${JSON.stringify(window)}`,
        ).toEqual(expected(loadSpans(etas), f, u));
      }
    }
    expect(matched).toBeGreaterThan(50);
  });

  it("refuses a window that ends before it starts, or a time with no offset", async () => {
    for (const path of ["trips", "loads"]) {
      await ok(send(owner, "GET", `/v1/${path}?from=0001-01-01T00:00:00Z&to=9999-12-31T23:59:59Z`));
      for (const q of [
        "from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z",
        "from=2026-12-01T00:00:00Z&to=2026-12-01T00:00:00Z",
        "from=2026-12-01",
        "to=2026-12-01T00:00:00",
        "from=0000-01-01T00:00:00Z",
        "from=0001-01-01T00:00:00%2B14:00",
        "to=9999-12-31T23:59:59-14:00",
      ]) {
        expect((await send(owner, "GET", `/v1/${path}?${q}`)).status, `${path} ${q}`).toBe(400);
      }
    }
  });
});

describe("order and paging", () => {
  it("pages both lists in either order, each record once, and never mixes cursors", async () => {
    for (let i = 0; i < 3; i += 1) await tripFor(await newLoad(Date.now(), Date.now() + DAY));
    for (const path of ["trips", "loads"] as const) {
      const oldest = await ids(owner, path);
      expect(await ids(owner, path, { order: "oldest" })).toEqual(oldest);
      const cursors: Record<string, string> = {};
      for (const order of ["oldest", "newest"]) {
        const seen: string[] = [];
        let cursor: string | null = null;
        do {
          const q = new URLSearchParams({ limit: "7", order, ...(cursor ? { cursor } : {}) });
          const body = await ok(send(owner, "GET", `/v1/${path}?${q}`));
          seen.push(...(body.items as Rec[]).map((r) => r.id));
          cursor = body.nextCursor as string | null;
          if (cursor) cursors[order] ??= cursor;
        } while (cursor);
        expect(seen).toEqual(order === "newest" ? [...oldest].reverse() : oldest);
      }
      // An oldest-first cursor is the one clients already hold: {id}.
      expect(Object.keys(JSON.parse(Buffer.from(cursors.oldest as string, "base64url").toString()))).toEqual([
        "id",
      ]);
      await refused(
        send(owner, "GET", `/v1/${path}?order=newest&cursor=${cursors.oldest}`),
        400,
        "invalid-cursor",
      );
      await refused(send(owner, "GET", `/v1/${path}?cursor=${cursors.newest}`), 400, "invalid-cursor");
      expect((await send(owner, "GET", `/v1/${path}?order=sideways`)).status).toBe(400);
    }
  });
});

describe("several statuses", () => {
  it("takes one, several with commas, or the parameter repeated", async () => {
    const l = await newLoad(Date.now(), Date.now() + DAY);
    const assigned = await tripFor(l);
    const planned = await ok(send(owner, "POST", "/v1/trips", {}), 201);
    const statuses = async (path: string, q: string) => [
      ...new Set(
        ((await ok(send(owner, "GET", `/v1/${path}?limit=200&${q}`))).items as Rec[]).map((r) => r.status),
      ),
    ];
    expect(await statuses("trips", "status=planned")).toEqual(["planned"]);
    for (const q of [
      "status=planned,assigned",
      "status=planned&status=assigned",
      "status=planned,assigned,planned",
    ]) {
      expect((await statuses("trips", q)).sort(), q).toEqual(["assigned", "planned"]);
    }
    expect(await ids(owner, "trips", { status: "assigned,planned" })).toEqual(
      expect.arrayContaining([assigned.id, planned.id]),
    );
    await ok(send(owner, "PUT", `/v1/trips/${assigned.id}/cancellation`, { reason: "weather" }));
    await ok(send(owner, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "weather" }));
    expect((await statuses("loads", "status=open,cancelled")).sort()).toEqual(["cancelled", "open"]);
    expect(await statuses("loads", "status=open")).toEqual(["open"]);
    for (const q of ["status=", "status=planned,", "status=planned,nope", "status=planned&status=nope"]) {
      expect((await send(owner, "GET", `/v1/trips?${q}`)).status, q).toBe(400);
    }
  });
});

describe("search", () => {
  let l: Rec;
  let tr: Rec;
  let trailer: Rec;
  beforeAll(async () => {
    const day = Date.parse("2030-05-01T12:00:00Z");
    l = await newLoad(day, day + DAY, { loadNumber: "ZEBRA_77", customerRef: "PO-55%off" });
    await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}/stops/${stopIds(l)[0]}`, {
        label: "Dock Nine",
        reference: "PU-4411",
      }),
    );
    trailer = await ok(send(owner, "POST", "/v1/trailers", { unitNumber: "VAN-909", type: "dry_van" }), 201);
    tr = await tripFor(l, dan.id, { tripNumber: "RUN-808", trailerIds: [trailer.id] });
  });

  it("finds a trip by its number, equipment, driver, load and places", async () => {
    const unit = (tr.truck as { unitNumber: string }).unitNumber;
    for (const q of [
      "run-808",
      unit.toLowerCase(),
      "van-909",
      "quill",
      "zebra_7",
      "dock ni",
      "peach",
      "macon, ga",
    ]) {
      expect(await ids(owner, "trips", { q }), q).toContain(tr.id);
    }
    for (const q of ["zebra%7", "PO-55", "PU-4411", "Acme", "no such thing"]) {
      expect(await ids(owner, "trips", { q }), q).not.toContain(tr.id);
    }
    // The trip stop's own label is the name shown in place of the load stop's.
    await setStop(stopIds(tr)[0], { label: "Gate Four" });
    expect(await ids(owner, "trips", { q: "gate four" })).toEqual([tr.id]);
    expect(await ids(owner, "trips", { q: "dock nine" })).toEqual([]);
  });

  it("finds a load by its number, reference, customer, trip and places", async () => {
    for (const q of [
      "ZEBRA_77",
      "55%off",
      "acme pap",
      "run-808",
      "pu-44",
      "dock nine",
      "lone star",
      "dallas, tx",
    ]) {
      expect(await ids(owner, "loads", { q }), q).toContain(l.id);
    }
    // What a load does not show finds nothing: its trip's truck and driver.
    for (const q of ["quill", "van-909", "ZEBRA%77", "gate four"]) {
      expect(await ids(owner, "loads", { q }), q).not.toContain(l.id);
    }
  });

  it("combines with the other filters", async () => {
    const q = "zebra";
    expect(
      await ids(owner, "trips", {
        q,
        order: "newest",
        status: "planned,assigned",
        from: "2030-05-02T00:00:00Z",
      }),
    ).toEqual([tr.id]);
    expect(await ids(owner, "trips", { q, to: "2030-05-01T00:00:00Z" })).toEqual([]);
    expect(
      await ids(owner, "loads", { q, customerId, status: "open", from: "2030-05-02T00:00:00Z" }),
    ).toEqual([l.id]);
  });

  it("never matches on what the caller is not shown", async () => {
    // Trips without their stops: the fields shown still match, stops never.
    expect((await list(tripsOnly, "trips", { q: "quill" })).map((r) => r.stops)).toEqual([undefined]);
    for (const q of ["zebra", "gate four", "peach", "macon"]) {
      expect(await ids(tripsOnly, "trips", { q }), q).toEqual([]);
      expect(await ids(selfNoStops, "trips", { q }), q).toEqual([]);
    }
    for (const h of [tripsOnly, selfNoStops]) {
      for (const q of ["from=2030-01-01T00:00:00Z", "to=2030-01-01T00:00:00Z"]) {
        const body = await refused(send(h, "GET", `/v1/trips?${q}`), 403, "insufficient_scope");
        expect(body.requiredScope).toContain("stops:read");
      }
    }
    // A driver sees their own trips' stops, and matches only on their own.
    expect(await ids(driverUser, "trips", { q: "peach", from: "2030-04-01T00:00:00Z" })).toEqual([tr.id]);
    // A driver's loads show no more than a number, so only paging and order.
    expect(await ids(driverUser, "loads", { order: "newest" })).toEqual([l.id]);
    for (const q of [
      "from=2030-01-01T00:00:00Z",
      "to=2030-01-01T00:00:00Z",
      "q=ZEBRA",
      "status=open,invoiced",
    ]) {
      await refused(send(driverUser, "GET", `/v1/loads?${q}`), 403, "insufficient_scope");
    }
  });
});

// After everything above, on the records it left.
it("counts what the window and the search find", async () => {
  const from = encodeURIComponent(new Date(Date.now() - 30 * DAY).toISOString());
  for (const path of ["/v1/trips", "/v1/loads"]) {
    await expectPages(t.app, owner, `${path}?from=${from}`);
    await expectPages(t.app, owner, `${path}?q=dallas&order=newest`);
  }
});
