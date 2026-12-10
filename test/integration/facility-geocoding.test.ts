import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { events, facility, job } from "../../src/db/schema/index.js";
import { facilityGeocodeHandler } from "../../src/facilities/geocode.js";
import {
  type AddressQuery,
  type GeocodeMatch,
  type Geocoder,
  GeocoderUnavailable,
} from "../../src/geocoding/geocoder.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

type H = Record<string, string>;
type Facility = {
  id: string;
  lat: number | null;
  lng: number | null;
  timezone: string | null;
  timezoneSource: string | null;
  geocode: {
    status: string;
    source: string | null;
    matchedAddress: string | null;
    geocodedAt: string | null;
  };
  [k: string]: unknown;
};

let t: TestApp;
let dispatcher: H;
let driver: H;
let owner: H;
let runner: JobRunner;

// The geocoder's next answers, in order: a match, null (no match), or an error.
let answers: (GeocodeMatch | null | Error)[] = [];
const asked: AddressQuery[] = [];
const geocoder: Geocoder = {
  async geocode(q) {
    asked.push(q);
    const next = answers.shift();
    if (next === undefined) throw new Error("the test gave no answer");
    if (next instanceof Error) throw next;
    return next;
  },
};

// Memphis, in America/Chicago, and Phoenix, in America/Phoenix.
const memphis: GeocodeMatch = {
  lat: 35.1495,
  lng: -90.049,
  source: "census",
  matchedAddress: "1 MAIN ST, MEMPHIS, TN",
};
const phoenix: GeocodeMatch = {
  lat: 33.4484,
  lng: -112.074,
  source: "nominatim",
  matchedAddress: "Phoenix, AZ",
};

beforeAll(async () => {
  t = await testApp();
  await createUser(t, {
    username: "geo-dispatcher",
    password: "correct horse battery",
    roles: ["dispatcher"],
  });
  await createUser(t, { username: "geo-driver", password: "correct horse battery", roles: ["driver"] });
  await createUser(t, { username: "geo-owner", password: "correct horse battery", roles: ["owner"] });
  dispatcher = (await accessTokenFor(t, "geo-dispatcher")).headers;
  owner = (await accessTokenFor(t, "geo-owner")).headers;
  driver = (await accessTokenFor(t, "geo-driver")).headers;
  runner = createJobRunner({
    db: t.db,
    handlers: [facilityGeocodeHandler(t.db, geocoder)],
    log: { log() {}, warn() {}, error() {} },
  });
});
afterAll(async () => {
  await t?.stop();
});
// Each test runs only its own facilities' jobs.
beforeEach(async () => {
  await t.db.delete(job);
  answers = [];
  asked.length = 0;
});

const send = async (method: string, path: string, body?: unknown, h: H = dispatcher) =>
  t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const read = async (id: string) => (await (await send("GET", `/v1/facilities/${id}`)).json()) as Facility;
const address = { line1: "1 Main St", line2: "Dock 4", city: "Memphis", state: "TN", postalCode: "38103" };
async function create(body: Record<string, unknown> = {}): Promise<Facility> {
  const res = await send("POST", "/v1/facilities", { name: "Somewhere", address, ...body });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()) as Facility;
}
const jobsFor = (id: string) =>
  t.db
    .select()
    .from(job)
    .where(eq(job.dedupeKey, `facility.geocode:${id}`));
const due = () =>
  t.db.execute(sql`update job set run_after = now() - interval '1 second' where status = 'queued'`);
const updates = (id: string) =>
  t.db
    .select()
    .from(events)
    .where(and(eq(events.entityId, id), eq(events.type, "facility.updated")))
    .orderBy(asc(events.id));
const quiet = { log() {}, warn() {}, error() {} };
// Runs every due job.
async function drain() {
  while (await runner.runOnce()) {}
}

describe("facility geocoding", () => {
  it("geocodes a facility created without coordinates, and fills its time zone", async () => {
    const f = await create();
    expect(f).toMatchObject({ lat: null, geocode: { status: "pending" }, timezone: null });
    expect(await jobsFor(f.id)).toMatchObject([{ status: "queued", kind: "facility.geocode" }]);
    answers = [memphis];
    await drain();
    // Line 2 is not sent.
    expect(asked).toEqual([
      { line1: "1 Main St", city: "Memphis", state: "TN", postalCode: "38103", country: "US" },
    ]);
    const after = await read(f.id);
    expect(after).toMatchObject({
      lat: 35.1495,
      lng: -90.049,
      geocode: { status: "geocoded", source: "census", matchedAddress: "1 MAIN ST, MEMPHIS, TN" },
      timezone: "America/Chicago",
      timezoneSource: "coordinates",
    });
    expect(after.geocode.geocodedAt).not.toBeNull();
    expect(await jobsFor(f.id)).toHaveLength(0);
    const [e] = await updates(f.id);
    expect(e).toMatchObject({ actorKind: "system", actorId: null });
    expect(e?.payload).toMatchObject({
      changed: ["coordinates", "geocode", "timezone"],
      before: { coordinates: { lat: null, lng: null }, geocode: { status: "pending" }, timezone: null },
      after: {
        coordinates: { lat: 35.1495, lng: -90.049 },
        geocode: { status: "geocoded", source: "census" },
        timezone: "America/Chicago",
      },
    });
  });

  it("hands a time zone from geocoding on to the terminals at the facility", async () => {
    const f = await create();
    const res = await send(
      "POST",
      "/v1/terminals",
      { name: "Memphis yard", facilityId: f.id, timezone: "America/New_York" },
      owner,
    );
    expect(res.status, await res.clone().text()).toBe(201);
    const terminal = (await res.json()) as { id: string };
    answers = [memphis];
    await drain();
    const after = (await (await send("GET", `/v1/terminals/${terminal.id}`, undefined, owner)).json()) as {
      timezone: string;
    };
    expect(after.timezone).toBe("America/Chicago");
    const [e] = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, terminal.id), eq(events.type, "terminal.updated")));
    expect(e).toMatchObject({
      actorKind: "system",
      payload: {
        changed: ["timezone"],
        before: { timezone: "America/New_York" },
        after: { timezone: "America/Chicago" },
      },
    });
  });

  it("keeps coordinates given by hand, looks up their time zone, and queues nothing", async () => {
    const f = await create({ lat: 33.4484, lng: -112.074 });
    expect(f).toMatchObject({
      geocode: { status: "manual" },
      timezone: "America/Phoenix",
      timezoneSource: "coordinates",
    });
    expect(await jobsFor(f.id)).toHaveLength(0);
  });

  it("keeps a time zone set by hand through geocoding", async () => {
    const f = await create({ timezone: "America/New_York" });
    answers = [memphis];
    await drain();
    expect(await read(f.id)).toMatchObject({
      geocode: { status: "geocoded" },
      timezone: "America/New_York",
      timezoneSource: "manual",
    });
    // null hands the time zone back to the coordinates.
    const res = await send("PATCH", `/v1/facilities/${f.id}`, { timezone: null });
    expect(await res.json()).toMatchObject({ timezone: "America/Chicago", timezoneSource: "coordinates" });
  });

  it("marks an address no geocoder matched not_found, without retrying", async () => {
    const f = await create();
    answers = [null];
    await drain();
    expect(await read(f.id)).toMatchObject({ lat: null, geocode: { status: "not_found" }, timezone: null });
    expect(await jobsFor(f.id)).toHaveLength(0);
    expect((await updates(f.id)).map((e) => (e.payload as { changed: string[] }).changed)).toEqual([
      ["geocode"],
    ]);
  });

  it("retries while the geocoders are down, then gives up as failed", async () => {
    const f = await create();
    answers = Array.from({ length: 10 }, () => new GeocoderUnavailable("census", "HTTP 503"));
    await drain();
    expect(await jobsFor(f.id)).toMatchObject([
      { status: "queued", attempts: 1, lastError: "census: HTTP 503" },
    ]);
    expect((await read(f.id)).geocode.status).toBe("pending");
    for (let i = 0; i < 9; i++) {
      await due();
      await drain();
    }
    expect(answers).toHaveLength(0);
    expect(await jobsFor(f.id)).toMatchObject([{ status: "failed", attempts: 10 }]);
    expect(await read(f.id)).toMatchObject({ lat: null, geocode: { status: "failed" } });
  });

  it("geocodes the new address when it changes, and keeps one job waiting", async () => {
    const f = await create();
    answers = [memphis];
    await drain();
    await send("PATCH", `/v1/facilities/${f.id}`, {
      address: { line1: "2 Van Buren St", city: "Phoenix", state: "AZ" },
    });
    await send("PATCH", `/v1/facilities/${f.id}`, {
      address: { line1: "3 Van Buren St", city: "Phoenix", state: "AZ" },
    });
    expect(await read(f.id)).toMatchObject({ lat: null, geocode: { status: "pending" }, timezone: null });
    expect(await jobsFor(f.id)).toHaveLength(1);
    answers = [phoenix];
    await drain();
    expect(asked.at(-1)?.line1).toBe("3 Van Buren St");
    expect(await read(f.id)).toMatchObject({ geocode: { status: "geocoded" }, timezone: "America/Phoenix" });
  });

  it("drops an answer that arrives after coordinates were set by hand", async () => {
    const f = await create();
    const slow: Geocoder = {
      async geocode() {
        await send("PATCH", `/v1/facilities/${f.id}`, { lat: 40.7128, lng: -74.006 });
        return memphis;
      },
    };
    const racer = createJobRunner({ db: t.db, handlers: [facilityGeocodeHandler(t.db, slow)] });
    await racer.runOnce();
    expect(await read(f.id)).toMatchObject({
      lat: 40.7128,
      geocode: { status: "manual" },
      timezone: "America/New_York",
    });
  });

  it("drops an answer for an address that has since changed", async () => {
    const f = await create();
    const slow: Geocoder = {
      async geocode() {
        await send("PATCH", `/v1/facilities/${f.id}`, {
          address: { line1: "2 Van Buren St", city: "Phoenix", state: "AZ" },
        });
        return memphis;
      },
    };
    const racer = createJobRunner({ db: t.db, handlers: [facilityGeocodeHandler(t.db, slow)] });
    await racer.runOnce();
    expect(await read(f.id)).toMatchObject({ lat: null, geocode: { status: "pending" } });
    expect(await jobsFor(f.id)).toMatchObject([{ status: "queued" }]);
  });

  it("an outage during an address change leaves the new address's job to answer", async () => {
    const f = await create();
    const down: Geocoder = {
      async geocode() {
        await send("PATCH", `/v1/facilities/${f.id}`, {
          address: { line1: "2 Van Buren St", city: "Phoenix", state: "AZ" },
        });
        throw new GeocoderUnavailable("census", "HTTP 503");
      },
    };
    const racer = createJobRunner({ db: t.db, handlers: [facilityGeocodeHandler(t.db, down)], log: quiet });
    await racer.runOnce();
    // The old address's job is dropped, not queued beside the new one.
    expect(await jobsFor(f.id)).toMatchObject([{ status: "queued", attempts: 0 }]);
    answers = [phoenix];
    await drain();
    expect(await read(f.id)).toMatchObject({ geocode: { status: "geocoded" }, timezone: "America/Phoenix" });
  });

  it("giving up on the old address does not fail the new one", async () => {
    const f = await create();
    // The old address's job is on its last attempt.
    await t.db.execute(sql`update job set attempts = 9 where payload->>'facilityId' = ${f.id}`);
    const down: Geocoder = {
      async geocode() {
        await send("PATCH", `/v1/facilities/${f.id}`, {
          address: { line1: "2 Van Buren St", city: "Phoenix", state: "AZ" },
        });
        throw new GeocoderUnavailable("census", "HTTP 503");
      },
    };
    const racer = createJobRunner({ db: t.db, handlers: [facilityGeocodeHandler(t.db, down)], log: quiet });
    await racer.runOnce();
    expect(await read(f.id)).toMatchObject({ geocode: { status: "pending" } });
    expect(await jobsFor(f.id)).toMatchObject([{ status: "queued", attempts: 0 }]);
    answers = [phoenix];
    await drain();
    expect(await read(f.id)).toMatchObject({ geocode: { status: "geocoded" }, timezone: "America/Phoenix" });
  });

  it("clearing coordinates by hand geocodes the address", async () => {
    const f = await create({ lat: 40.7128, lng: -74.006 });
    const res = await send("PATCH", `/v1/facilities/${f.id}`, { lat: null, lng: null });
    expect(await res.json()).toMatchObject({ lat: null, geocode: { status: "pending" }, timezone: null });
    answers = [memphis];
    await drain();
    expect(await read(f.id)).toMatchObject({ geocode: { status: "geocoded" } });
  });

  describe("POST /v1/facilities/{id}/geocode", () => {
    it("geocodes again after not_found", async () => {
      const f = await create();
      answers = [null];
      await drain();
      const res = await send("POST", `/v1/facilities/${f.id}/geocode`);
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ geocode: { status: "pending" } });
      answers = [memphis];
      await drain();
      expect(await read(f.id)).toMatchObject({ geocode: { status: "geocoded" } });
    });

    it("replaces coordinates set by hand, keeping a time zone set by hand", async () => {
      const f = await create({ lat: 40.7128, lng: -74.006, timezone: "America/New_York" });
      const res = await send("POST", `/v1/facilities/${f.id}/geocode`);
      expect(await res.json()).toMatchObject({
        lat: null,
        geocode: { status: "pending" },
        timezoneSource: "manual",
      });
      answers = [memphis];
      await drain();
      expect(await read(f.id)).toMatchObject({ lat: 35.1495, timezone: "America/New_York" });
    });

    it("hands the state's time zone on to the terminals when the old coordinates go (#43)", async () => {
      // Placed by hand in Memphis, though the address is in Georgia.
      const f = await create({
        address: { line1: "1 Peachtree St", city: "Atlanta", state: "GA" },
        lat: 35.1495,
        lng: -90.049,
      });
      expect(f).toMatchObject({ timezone: "America/Chicago", timezoneSource: "coordinates" });
      const res = await send("POST", "/v1/terminals", { name: "Atlanta yard", facilityId: f.id }, owner);
      expect(res.status, await res.clone().text()).toBe(201);
      const terminal = (await res.json()) as { id: string; timezone: string };
      expect(terminal.timezone).toBe("America/Chicago");
      const again = await send("POST", `/v1/facilities/${f.id}/geocode`);
      expect(await again.json()).toMatchObject({ timezone: "America/New_York", timezoneSource: "state" });
      const after = (await (await send("GET", `/v1/terminals/${terminal.id}`, undefined, owner)).json()) as {
        timezone: string;
      };
      expect(after.timezone).toBe("America/New_York");
      const [e] = await t.db
        .select()
        .from(events)
        .where(and(eq(events.entityId, terminal.id), eq(events.type, "terminal.updated")));
      expect(e?.payload).toMatchObject({
        changed: ["timezone"],
        before: { timezone: "America/Chicago" },
        after: { timezone: "America/New_York" },
      });
    });

    it("runs a job waiting on backoff now", async () => {
      const f = await create();
      answers = [new GeocoderUnavailable("census", "down")];
      await drain();
      expect(await runner.runOnce()).toBe(false);
      await send("POST", `/v1/facilities/${f.id}/geocode`);
      expect(await jobsFor(f.id)).toMatchObject([{ status: "queued", attempts: 0 }]);
      answers = [memphis];
      await drain();
      expect((await read(f.id)).geocode.status).toBe("geocoded");
    });

    it("needs facilities:write, and a facility", async () => {
      const f = await create();
      expect((await send("POST", `/v1/facilities/${f.id}/geocode`, undefined, driver)).status).toBe(403);
      expect((await send("POST", "/v1/facilities/0190a0a0-0000-7000-8000-000000000000/geocode")).status).toBe(
        404,
      );
      expect((await send("POST", "/v1/facilities/nope/geocode")).status).toBe(404);
    });
  });

  it("refuses coordinates without a geocode status that has them", async () => {
    const f = await create();
    await expect(
      t.db.update(facility).set({ lat: 1, lng: 1 }).where(eq(facility.id, f.id)),
    ).rejects.toThrow();
  });
});
