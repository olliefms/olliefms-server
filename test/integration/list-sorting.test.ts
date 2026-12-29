import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { principal } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// sort= on the lists that take it (docs/design/list-sorting.md).

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
// biome-ignore lint/suspicious/noExplicitAny: records of every kind
type Rec = Record<string, any> & { id: string };
type Page = { items: Rec[]; nextCursor: string | null; total?: number; sort?: string };

let t: TestApp;
let owner: H;
let narrow: H; // reads the lists, but no rates and no stops
let driverUser: H;
let yard: Rec;
let acme: Rec;

const send = (h: H, method: string, path: string, body?: unknown) =>
  t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as Rec;
}
const add = (path: string, body: unknown) => ok(send(owner, "POST", path, body), 201);
const problemOf = async (h: H, path: string) => {
  const r = await send(h, "GET", path);
  return [r.status, ((await r.json()) as { type: string }).type.split("/").at(-1)];
};
const list = async (path: string, params: Record<string, string>, h = owner) =>
  (await ok(send(h, "GET", `${path}?${new URLSearchParams(params)}`))) as unknown as Page;

// The whole list in this sort: read two at a time by cursor, and the same
// opened by offset.
async function sorted(path: string, sort: string, params: Record<string, string> = {}, h = owner) {
  const items: Rec[] = [];
  let cursor: string | null = null;
  do {
    const page: Page = await list(path, { ...params, sort, limit: "2", ...(cursor ? { cursor } : {}) }, h);
    expect(page.sort).toBe(sort);
    items.push(...page.items);
    cursor = page.nextCursor;
    expect(items.length).toBeLessThan(100);
  } while (cursor);
  const ids = items.map((r) => r.id);
  expect(new Set(ids).size).toBe(ids.length);
  const late = await list(path, { ...params, sort, limit: "2", offset: "1", total: "true" }, h);
  expect(late.items.map((r) => r.id)).toEqual(ids.slice(1, 3));
  expect(late.total).toBe(ids.length);
  if (late.nextCursor) {
    const next = await list(path, { ...params, sort, limit: "2", cursor: late.nextCursor }, h);
    expect(next.items.map((r) => r.id)).toEqual(ids.slice(3, 5));
  }
  return items;
}
const values = async (path: string, sort: string, of: (r: Rec) => unknown) =>
  (await sorted(path, sort)).map(of);

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "so-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "so-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "so-owner")).headers;
  narrow = (await accessTokenFor(t, "so-owner", [SCOPE.loadsRead, SCOPE.tripsRead, SCOPE.assetsRead]))
    .headers;
  const place = (name: string, city: string, state: string) =>
    add("/v1/facilities", {
      name,
      address: { line1: "1 Main St", city, state },
      lat: 33,
      lng: -90,
      timezone: "America/Chicago",
    });
  yard = await place("Yard 10", "Macon", "GA");
  await place("yard 9", "Dallas", "TX");
  await place("Annex", "Dallas", "GA");
  acme = await add("/v1/customers", { name: "acme" });
});
afterAll(async () => {
  await t?.stop();
});

describe("sort", () => {
  it("sorts trucks and trailers as people read unit numbers, and by due dates with none last", async () => {
    for (const path of ["/v1/trucks", "/v1/trailers"]) {
      const more = path === "/v1/trailers" ? { type: "dry_van" } : {};
      const due = ["2027-03-01", undefined, "2026-01-05", "2027-03-01", undefined];
      for (const [i, unitNumber] of ["10", "a2", "9", "A10", "100"].entries()) {
        await add(path, { unitNumber, ...more, ...(due[i] ? { inspectionDueOn: due[i] } : {}) });
      }
      const unit = (r: Rec) => r.unitNumber;
      expect(await values(path, "unitNumber", unit)).toEqual(["9", "10", "100", "a2", "A10"]);
      expect(await values(path, "-unitNumber", unit)).toEqual(["A10", "a2", "100", "10", "9"]);
      // Equal ones, and those without a date, go oldest first both ways.
      expect(await values(path, "inspectionDueOn", unit)).toEqual(["9", "10", "A10", "a2", "100"]);
      expect(await values(path, "-inspectionDueOn", unit)).toEqual(["10", "A10", "9", "a2", "100"]);
      // With no dates at all it is still a whole order.
      expect(await values(path, "registrationExpiresOn", unit)).toEqual(["10", "a2", "9", "A10", "100"]);
      // It goes together with the filters.
      expect((await sorted(path, "unitNumber", { q: "10" })).map(unit)).toEqual(["10", "100", "A10"]);
    }
  });

  it("sorts drivers, customers and facilities", async () => {
    for (const [name, licenseExpiresOn] of [
      ["zed Young", "2027-01-01"],
      ["Amy Pond", "2026-12-30"],
      ["bob Hale", undefined],
    ]) {
      await add("/v1/drivers", { name, ...(licenseExpiresOn ? { licenseExpiresOn } : {}) });
    }
    const name = (r: Rec) => r.name;
    expect(await values("/v1/drivers", "name", name)).toEqual(["Amy Pond", "bob Hale", "zed Young"]);
    expect(await values("/v1/drivers", "-licenseExpiresOn", name)).toEqual([
      "zed Young",
      "Amy Pond",
      "bob Hale",
    ]);
    expect((await sorted("/v1/drivers", "medicalCardExpiresOn")).length).toBe(3);

    await add("/v1/customers", { name: "Zenith" });
    await add("/v1/customers", { name: "Birch 'n\\Co" });
    expect(await values("/v1/customers", "-name", name)).toEqual(["Zenith", "Birch 'n\\Co", "acme"]);

    expect(await values("/v1/facilities", "name", name)).toEqual(["Annex", "yard 9", "Yard 10"]);
    // By city, then state.
    expect(await values("/v1/facilities", "city", name)).toEqual(["Annex", "yard 9", "Yard 10"]);
    expect(await values("/v1/facilities", "-city", name)).toEqual(["Yard 10", "yard 9", "Annex"]);
  });

  it("sorts loads, trips and invoices", async () => {
    const zenith = (await list("/v1/customers", { q: "Zenith" })).items[0];
    const days = [12, 10, 11];
    for (const [i, day] of days.entries()) {
      const stop = (type: string, d: number) => ({
        type,
        facilityId: yard.id,
        appointmentKind: "appointment",
        appointmentStart: `2026-11-${d}T08:00`,
      });
      const l = await add("/v1/loads", {
        loadNumber: `L-${i + 8}`,
        customerId: i === 1 ? zenith?.id : acme.id,
        stops: [stop("pickup", day), stop("delivery", 20 - i)],
        rateItems: [{ type: "linehaul", amount: [900, 1000.5, 95][i] }],
      });
      await add("/v1/trips", {
        tripNumber: `T${i + 9}`,
        stops: l.stops.map((s: Rec) => ({ loadStopId: s.id })),
      });
      // Served right on time.
      await t.db.execute(sql`update trip_stop ts set arrival_source = 'manual', departure_source = 'manual',
        actual_arrival = ls.appointment_start, actual_departure = ls.appointment_start
        from load_stop ls where ls.id = ts.load_stop_id and ls.load_id = ${l.id}`);
      await add("/v1/invoices", { loadId: l.id });
    }
    const n = (r: Rec) => r.loadNumber;
    expect(await values("/v1/loads", "-loadNumber", n)).toEqual(["L-10", "L-9", "L-8"]);
    expect(await values("/v1/loads", "customerName", n)).toEqual(["L-8", "L-10", "L-9"]);
    expect(await values("/v1/loads", "firstAppointment", n)).toEqual(["L-9", "L-10", "L-8"]);
    expect(await values("/v1/loads", "lastAppointment", n)).toEqual(["L-10", "L-9", "L-8"]);
    expect(await values("/v1/loads", "-rateTotal", n)).toEqual(["L-9", "L-8", "L-10"]);
    // sort wins over order.
    expect((await sorted("/v1/loads", "loadNumber", { order: "newest" })).map(n)).toEqual([
      "L-8",
      "L-9",
      "L-10",
    ]);

    const no = (r: Rec) => r.tripNumber;
    // One with no times at all, last either way.
    await add("/v1/trips", { tripNumber: "T1", stops: [] });
    expect(await values("/v1/trips", "tripNumber", no)).toEqual(["T1", "T9", "T10", "T11"]);
    expect(await values("/v1/trips", "start", no)).toEqual(["T10", "T11", "T9", "T1"]);
    expect(await values("/v1/trips", "-end", no)).toEqual(["T9", "T10", "T11", "T1"]);

    const invoices = await sorted("/v1/invoices", "balance");
    expect(invoices.map((r) => r.balance)).toEqual([95, 900, 1000.5]);
    expect(await values("/v1/invoices", "-customerName", (r) => r.billTo.name)).toEqual([
      "Zenith",
      "acme",
      "acme",
    ]);
  });

  it("sorts statements, drafts without a stored net pay last", async () => {
    const drivers = (await list("/v1/drivers", {})).items;
    const made: Rec[] = [];
    for (const [i, payDate] of ["2026-12-20", "2026-12-10", "2026-12-15"].entries()) {
      const period = { periodStart: "2026-11-01", periodEnd: "2026-11-07", payDate };
      made.push(await add("/v1/settlements", { driverId: drivers[i]?.id, ...period }));
    }
    await ok(send(owner, "POST", `/v1/settlements/${made[1]?.id}/approve`));
    const day = (r: Rec) => r.payDate.slice(8);
    expect(await values("/v1/settlements", "payDate", day)).toEqual(["10", "15", "20"]);
    expect(await values("/v1/settlements", "driverName", (r) => r.driverName)).toEqual([
      "Amy Pond",
      "bob Hale",
      "zed Young",
    ]);
    expect(await values("/v1/settlements", "netPay", day)).toEqual(["10", "20", "15"]);
    expect(await values("/v1/settlements", "-netPay", day)).toEqual(["10", "20", "15"]);
  });

  it("refuses a sort by what the caller is not shown", async () => {
    const refused = [403, "insufficient-scope"];
    const status = async (h: H, path: string) => (await send(h, "GET", path)).status;
    for (const path of [
      "/v1/loads?sort=rateTotal",
      "/v1/loads?sort=-rateTotal",
      "/v1/invoices?sort=balance",
      "/v1/trips?sort=start",
      "/v1/trips?sort=-end",
    ]) {
      expect(await status(narrow, path), path).toBe(refused[0]);
    }
    for (const path of [
      "/v1/loads?sort=firstAppointment",
      "/v1/invoices?sort=dueOn",
      "/v1/trips?sort=tripNumber",
    ]) {
      expect(await status(narrow, path), path).toBe(200);
    }
    // A driver sees a load's number, and not its customer or appointments.
    const [me] = await t.db.select().from(principal).where(eq(principal.username, "so-driver"));
    await add("/v1/drivers", { name: "Dan", principalId: me?.id });
    driverUser = (await accessTokenFor(t, "so-driver")).headers;
    expect(await status(driverUser, "/v1/loads?sort=loadNumber")).toBe(200);
    for (const field of ["customerName", "-firstAppointment", "lastAppointment", "rateTotal"]) {
      expect(await status(driverUser, `/v1/loads?sort=${field}`), field).toBe(403);
    }
    expect(await list("/v1/loads", { sort: "loadNumber", total: "true" }, driverUser)).toEqual({
      items: [],
      nextCursor: null,
      total: 0,
      sort: "loadNumber",
    });
  });

  it("refuses unknown fields and cursors from another order", async () => {
    expect((await problemOf(owner, "/v1/trucks?sort=vin"))[0]).toBe(400);
    const cursorOf = async (params: Record<string, string>) =>
      (await list("/v1/trucks", { limit: "2", ...params })).nextCursor ?? "";
    const byUnit = await cursorOf({ sort: "unitNumber" });
    const byAge = await cursorOf({});
    const forged = (key: unknown[]) =>
      Buffer.from(JSON.stringify({ id: yard.id, sort: "inspectionDueOn", key })).toString("base64url");
    for (const [cursor, sort] of [
      [byUnit, "-unitNumber"],
      [byUnit, ""],
      [byAge, "unitNumber"],
      [forged(["x"]), "inspectionDueOn"],
      [forged([]), "inspectionDueOn"],
      [forged(["1", "2"]), "inspectionDueOn"],
    ] as const) {
      expect(await problemOf(owner, `/v1/trucks?cursor=${cursor}${sort && `&sort=${sort}`}`), sort).toEqual([
        400,
        "invalid-cursor",
      ]);
    }
    for (const order of ["oldest", "newest"]) {
      const { nextCursor } = await list("/v1/loads", { limit: "1", sort: "loadNumber" });
      expect(await problemOf(owner, `/v1/loads?order=${order}&cursor=${nextCursor}`)).toEqual([
        400,
        "invalid-cursor",
      ]);
    }
  });

  it("every sort the API names works", async () => {
    const spec = JSON.parse(readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"));
    let seen = 0;
    for (const [path, methods] of Object.entries<Rec>(spec.paths)) {
      const sort = methods.get?.parameters?.find((p: Rec) => p.name === "sort");
      if (!sort) continue;
      seen++;
      for (const field of sort.schema.enum) await sorted(path, field);
    }
    expect(seen).toBe(10);
  });

  it("says where a dropped trailer stands to those who may read facilities", async () => {
    const [truck] = (await list("/v1/trucks", {})).items;
    const [trailer] = (await list("/v1/trailers", {})).items;
    const read = (h: H) => ok(send(h, "GET", `/v1/trailers/${trailer?.id}`));
    expect((await read(owner)).droppedFacility).toBeNull();
    await ok(send(owner, "PUT", `/v1/trucks/${truck?.id}/trailers`, { trailerIds: [trailer?.id] }));
    expect((await read(owner)).droppedFacility).toBeNull();
    await ok(
      send(owner, "PUT", `/v1/trucks/${truck?.id}/trailers`, { trailerIds: [], dropFacilityId: yard.id }),
    );
    const place = { id: yard.id, name: "Yard 10", city: "Macon", state: "GA" };
    expect(await read(owner)).toMatchObject({ droppedFacilityId: yard.id, droppedFacility: place });
    const [listed] = (await list("/v1/trailers", { droppedFacilityId: yard.id })).items;
    expect(listed?.droppedFacility).toEqual(place);
    const hidden = await read(narrow);
    expect(hidden.droppedFacilityId).toBe(yard.id);
    expect(hidden).not.toHaveProperty("droppedFacility");
  });
});
