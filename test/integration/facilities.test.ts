import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events, facility, user as userTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Facility = {
  id: string;
  name: string;
  address: Record<string, string | null>;
  lat: number | null;
  lng: number | null;
  tags: string[];
  contacts: Record<string, string>[];
  archived: boolean;
  [k: string]: unknown;
};
type Page = { items: Facility[]; nextCursor: string | null };

let t: TestApp;
let owner: H;
let dispatcher: H;
let driver: H;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "fc-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "fc-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "fc-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "fc-owner")).headers;
  dispatcher = (await accessTokenFor(t, "fc-dispatcher")).headers;
  driver = (await accessTokenFor(t, "fc-driver")).headers;
});
afterAll(async () => {
  await t?.stop();
});

const json = { "content-type": "application/json" };
const send = (method: string, path: string, h: H, body?: unknown, extra: H = {}) =>
  t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : json), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const get = (h: H, path: string) => send("GET", path, h);
const list = async (query: string) =>
  (await (await get(dispatcher, `/v1/facilities${query}`)).json()) as Page;

async function create(body: Record<string, unknown>, h: H = dispatcher): Promise<Facility> {
  const res = await send("POST", "/v1/facilities", h, body);
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()) as Facility;
}

describe("facilities", () => {
  let sims: Facility;
  let google: Facility;

  it("refuses a caller without facilities:read", async () => {
    expect((await get(driver, "/v1/facilities")).status).toBe(403);
    expect((await send("POST", "/v1/facilities", driver, { name: "x", address: "y" })).status).toBe(403);
  });

  it("creates a facility, with tags made lowercase and distinct", async () => {
    sims = await create({
      name: "SIMS Recycling - La Vergne, TN",
      address: { line1: "417 New Sanford Rd", city: "La Vergne", state: "tn", postalCode: "37086" },
      lat: 35.9908,
      lng: -86.5749,
      timezone: "America/Chicago",
      tags: ["Shipper", "jql", "shipper"],
      contacts: [{ name: "Dock", phone: "+1 615 555 0100", notes: "  " }],
    });
    expect(sims).toMatchObject({
      address: {
        line1: "417 New Sanford Rd",
        line2: null,
        city: "La Vergne",
        state: "TN",
        postalCode: "37086",
        country: "US",
      },
      lat: 35.9908,
      lng: -86.5749,
      geocode: { status: "manual", source: null, matchedAddress: null, geocodedAt: null },
      timezone: "America/Chicago",
      timezoneSource: "manual",
      notes: null,
      tags: ["shipper", "jql"],
      contacts: [{ name: "Dock", phone: "+1 615 555 0100" }],
      archived: false,
    });
    google = await create({
      name: "GOOGLE 100% Sterling",
      address: { line1: "43714 Efficiency Dr", line2: "Bldg 1A", city: "Sterling", state: "VA" },
    });
    expect(google).toMatchObject({
      lat: null,
      lng: null,
      geocode: { status: "pending" },
      // Provisional until geocoding answers: Virginia lies in one zone (review D7).
      timezone: "America/New_York",
      timezoneSource: "state",
      tags: [],
      contacts: [],
    });
  });

  it("validates its fields", async () => {
    const a = { line1: "1 Main St", city: "Here", state: "TN" };
    const cases: unknown[] = [
      { name: "No address" },
      { name: "Text address", address: "1 Main St, Here, TN" },
      { name: "No city", address: { line1: "1 Main St", state: "TN" } },
      { name: "Bad country", address: { ...a, country: "USA" } },
      { name: "Odd address", address: { ...a, county: "Rutherford" } },
      { name: "Half", address: a, lat: 10 },
      { name: "Far", address: a, lat: 91, lng: 0 },
      { name: "Far", address: a, lat: 0, lng: 181 },
      { name: "Zone", address: a, timezone: "Nowhere/Here" },
      { name: "Empty contact", address: a, contacts: [{}] },
      { name: "Odd contact", address: a, contacts: [{ fax: "1" }] },
      { name: "Extra", address: a, geocode: true },
      { name: "Tags", address: a, tags: Array.from({ length: 51 }, (_, i) => `t${i}`) },
    ];
    for (const body of cases) {
      const res = await send("POST", "/v1/facilities", dispatcher, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const half = await send("PATCH", `/v1/facilities/${sims.id}`, dispatcher, { lat: null });
    expect(half.status).toBe(400);
  });

  it("finds facilities by text in the name or address, taken literally, and by tag", async () => {
    expect((await list("?q=la%20vergne")).items.map((f) => f.id)).toEqual([sims.id]);
    expect((await list("?q=efficiency")).items.map((f) => f.id)).toEqual([google.id]);
    // % and _ are not wildcards.
    expect((await list("?q=100%25")).items.map((f) => f.id)).toEqual([google.id]);
    expect((await list("?q=_")).items).toEqual([]);
    expect((await list("?tag=SHIPPER")).items.map((f) => f.id)).toEqual([sims.id]);
    expect((await list("?state=va")).items.map((f) => f.id)).toEqual([google.id]);
  });

  it("clears the coordinates when the address changes without new ones, and queues a geocode", async () => {
    const moved = await send("PATCH", `/v1/facilities/${sims.id}`, dispatcher, {
      address: { line1: "500 Other Rd", city: "La Vergne", state: "TN" },
    });
    expect(await moved.json()).toMatchObject({
      address: { line1: "500 Other Rd", postalCode: null },
      lat: null,
      lng: null,
      geocode: { status: "pending", source: null },
      // Set by hand, so it stays.
      timezone: "America/Chicago",
      timezoneSource: "manual",
    });
    const placed = await send("PATCH", `/v1/facilities/${sims.id}`, dispatcher, {
      address: { line1: "417 New Sanford Rd", city: "La Vergne", state: "TN", postalCode: "37086" },
      lat: 35.99,
      lng: -86.57,
    });
    expect(await placed.json()).toMatchObject({ lat: 35.99, lng: -86.57 });
    // East or west alone is a move too.
    const west = await send("PATCH", `/v1/facilities/${sims.id}`, dispatcher, { lat: 35.99, lng: -86.6 });
    expect(await west.json()).toMatchObject({ lat: 35.99, lng: -86.6 });
    const cleared = await send("PATCH", `/v1/facilities/${sims.id}`, dispatcher, { lat: null, lng: null });
    expect(await cleared.json()).toMatchObject({ lat: null, lng: null });
    const [row] = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, sims.id), eq(events.type, "facility.updated")));
    expect(row?.payload).toMatchObject({
      changed: ["address", "coordinates", "geocode"],
      // The first change: a new address without coordinates clears them.
      before: { coordinates: { lat: 35.9908, lng: -86.5749 } },
      after: { address: { line1: "500 Other Rd", city: "La Vergne" }, coordinates: { lat: null, lng: null } },
    });
  });

  it("writes nothing when the contacts sent are the ones it has", async () => {
    const contacts = [{ name: "Gate", phone: "+1 703 555 0100", email: "gate@example.com" }];
    const first = await send("PATCH", `/v1/facilities/${google.id}`, dispatcher, { contacts });
    const before = (await first.json()) as Facility;
    const count = async () => (await t.db.select().from(events).where(eq(events.entityId, google.id))).length;
    const events0 = await count();
    const again = await send("PATCH", `/v1/facilities/${google.id}`, dispatcher, { contacts, tags: [] });
    expect(again.status).toBe(200);
    expect(((await again.json()) as Facility).updatedAt).toBe(before.updatedAt);
    expect(await count()).toBe(events0);
  });

  it("archives a facility out of the default list, and restores it", async () => {
    const res = await send("PATCH", `/v1/facilities/${google.id}`, dispatcher, { archived: true });
    expect(await res.json()).toMatchObject({ archived: true });
    expect((await list("")).items.map((f) => f.id)).toEqual([sims.id]);
    expect((await list("?archived=true")).items.map((f) => f.id)).toEqual([google.id]);
    expect((await list("?archived=any")).items).toHaveLength(2);
    await send("PATCH", `/v1/facilities/${google.id}`, dispatcher, { archived: false });
    expect((await list("")).items).toHaveLength(2);
  });

  it("pages the list in creation order", async () => {
    const one = await list("?limit=1");
    expect(one.items.map((f) => f.id)).toEqual([sims.id]);
    const two = await list(`?limit=1&cursor=${one.nextCursor}`);
    expect(two.items.map((f) => f.id)).toEqual([google.id]);
    expect(two.nextCursor).toBeNull();
    expect((await get(dispatcher, "/v1/facilities?cursor=nope")).status).toBe(400);
  });

  it("deletes only with facilities:delete", async () => {
    const doomed = await create({
      name: "Mistake",
      address: { line1: "1 Nowhere", city: "Nowhere", state: "TN" },
    });
    expect((await send("DELETE", `/v1/facilities/${doomed.id}`, dispatcher)).status).toBe(403);
    const key = { "idempotency-key": "fc-delete-1" };
    expect((await send("DELETE", `/v1/facilities/${doomed.id}`, owner, undefined, key)).status).toBe(204);
    // A replay answers as the first call did.
    expect((await send("DELETE", `/v1/facilities/${doomed.id}`, owner, undefined, key)).status).toBe(204);
    expect((await send("DELETE", `/v1/facilities/${doomed.id}`, owner)).status).toBe(404);
    expect((await get(dispatcher, `/v1/facilities/${doomed.id}`)).status).toBe(404);
    expect(await t.db.select().from(facility).where(eq(facility.id, doomed.id))).toEqual([]);
    const deleted = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, doomed.id), eq(events.type, "facility.deleted")));
    expect(deleted.map((e) => e.payload)).toEqual([{ name: "Mistake" }]);
  });

  it("keeps a terminal's facility: no delete, and no archive while the terminal is active", async () => {
    const yard = await create({
      name: "Yard",
      address: { line1: "1 Yard Rd", city: "Atlanta", state: "GA" },
    });
    const made = await send("POST", "/v1/terminals", owner, {
      name: "Atlanta",
      timezone: "America/New_York",
      facilityId: yard.id,
    });
    expect(made.status).toBe(201);
    const terminal = (await made.json()) as { id: string };
    const gone = await send("DELETE", `/v1/facilities/${yard.id}`, owner);
    expect(gone.status).toBe(409);
    expect(await gone.json()).toMatchObject({ type: `${PROBLEM}facility-in-use` });
    expect((await get(dispatcher, `/v1/facilities/${yard.id}`)).status).toBe(200);
    const archived = await send("PATCH", `/v1/facilities/${yard.id}`, dispatcher, { archived: true });
    expect(archived.status).toBe(409);
    expect(await archived.json()).toMatchObject({ type: `${PROBLEM}facility-in-use` });
    // A second terminal takes the default, so the first can be archived; then its yard can be.
    await send("POST", "/v1/terminals", owner, { name: "Other", timezone: "UTC", isDefault: true });
    expect((await send("PATCH", `/v1/terminals/${terminal.id}`, owner, { archived: true })).status).toBe(200);
    expect((await send("PATCH", `/v1/facilities/${yard.id}`, dispatcher, { archived: true })).status).toBe(
      200,
    );
    // An archived terminal cannot come back onto an archived facility.
    const back = await send("PATCH", `/v1/terminals/${terminal.id}`, owner, { archived: false });
    expect(back.status).toBe(409);
    expect(await back.json()).toMatchObject({ type: `${PROBLEM}facility-unavailable` });
  });

  it("hands a new time zone on to the terminals at the facility", async () => {
    const depot = await create({
      name: "Depot",
      address: { line1: "2 Depot Rd", city: "Memphis", state: "TN" },
      timezone: "America/Chicago",
    });
    // The terminal takes the facility's time zone, and refuses another.
    const made = await send("POST", "/v1/terminals", owner, { name: "Memphis", facilityId: depot.id });
    expect(made.status).toBe(201);
    const terminal = (await made.json()) as { id: string; timezone: string };
    expect(terminal.timezone).toBe("America/Chicago");
    const clash = await send("PATCH", `/v1/terminals/${terminal.id}`, owner, { timezone: "UTC" });
    expect(clash.status).toBe(409);
    expect(await clash.json()).toMatchObject({ type: `${PROBLEM}timezone-mismatch` });
    // Changing the facility's moves the terminal's with it.
    const moved = await send("PATCH", `/v1/facilities/${depot.id}`, dispatcher, {
      timezone: "America/New_York",
    });
    expect(moved.status).toBe(200);
    const after = (await (await get(owner, `/v1/terminals/${terminal.id}`)).json()) as { timezone: string };
    expect(after.timezone).toBe("America/New_York");
    const followed = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, terminal.id), eq(events.type, "terminal.updated")));
    expect(followed.map((e) => e.payload)).toContainEqual({
      changed: ["timezone"],
      before: { timezone: expect.any(String) },
      after: { timezone: "America/New_York" },
    });
    // Clearing the facility's leaves the terminal's as it was.
    await send("PATCH", `/v1/facilities/${depot.id}`, dispatcher, { timezone: null });
    const kept = (await (await get(owner, `/v1/terminals/${terminal.id}`)).json()) as { timezone: string };
    expect(kept.timezone).toBe("America/New_York");
  });

  it("judges a write on the caller's account now, not on its token", async () => {
    await createUser(t, { username: "fc-fleet", password: PASSWORD, roles: ["fleet_manager"] });
    const fleet = (await accessTokenFor(t, "fc-fleet")).headers;
    const doomed = await create({
      name: "Demoted",
      address: { line1: "3 Any St", city: "Here", state: "TN" },
    });
    const [user] = await t.db.select().from(userTable).where(eq(userTable.username, "fc-fleet"));
    const demote = await send("PUT", `/v1/idp/users/${user?.id}/roles`, owner, { roles: ["dispatcher"] });
    expect(demote.status).toBe(200);
    // The token still carries facilities:delete; the account no longer does.
    const res = await send("DELETE", `/v1/facilities/${doomed.id}`, fleet);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: `${PROBLEM}insufficient_scope` });
    expect((await get(dispatcher, `/v1/facilities/${doomed.id}`)).status).toBe(200);
  });

  it("has trigram indexes for the text search", async () => {
    const { rows } = await t.pool.query<{ indexname: string }>(
      "select indexname from pg_indexes where tablename = 'facility' and indexdef like '%gin_trgm_ops%' order by 1",
    );
    expect(rows.map((r) => r.indexname)).toEqual([
      "facility_address_line1_trgm_idx",
      "facility_city_trgm_idx",
      "facility_name_trgm_idx",
    ]);
  });

  it("answers 404 for an id that is not a facility's", async () => {
    expect((await get(dispatcher, "/v1/facilities/nope")).status).toBe(404);
    expect((await send("PATCH", "/v1/facilities/nope", dispatcher, { notes: "x" })).status).toBe(404);
    expect((await send("DELETE", "/v1/facilities/nope", owner)).status).toBe(404);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/facilities");
  await expectPages(t.app, owner, "/v1/facilities?q=a");
});
