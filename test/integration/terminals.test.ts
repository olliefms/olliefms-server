import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { events, facility, terminal } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Terminal = { id: string; name: string; isDefault: boolean; archived: boolean; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;
let driver: H;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "tm-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "tm-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "tm-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "tm-owner")).headers;
  dispatcher = (await accessTokenFor(t, "tm-dispatcher")).headers;
  driver = (await accessTokenFor(t, "tm-driver")).headers;
});
afterAll(async () => {
  await t?.stop();
});

const json = { "content-type": "application/json" };
const post = (h: H, body: unknown, extra: H = {}) =>
  t.app.request("/v1/terminals", {
    method: "POST",
    headers: { ...h, ...json, ...extra },
    body: JSON.stringify(body),
  });
const patch = (h: H, id: string, body: unknown, extra: H = {}) =>
  t.app.request(`/v1/terminals/${id}`, {
    method: "PATCH",
    headers: { ...h, ...json, ...extra },
    body: JSON.stringify(body),
  });
const get = (h: H, path: string) => t.app.request(path, { headers: h });

async function create(body: Record<string, unknown>): Promise<Terminal> {
  const res = await post(owner, body);
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()) as Terminal;
}

const defaults = async () =>
  (await t.db.select({ id: terminal.id }).from(terminal).where(eq(terminal.isDefault, true))).map(
    (r) => r.id,
  );

describe("terminals", () => {
  let first: Terminal;
  let second: Terminal;

  it("refuses a caller without terminals:read, and a dispatcher's write", async () => {
    expect((await get(driver, "/v1/terminals")).status).toBe(403);
    expect((await post(dispatcher, { name: "Nope", timezone: "America/Chicago" })).status).toBe(403);
    expect((await get(dispatcher, "/v1/terminals")).status).toBe(200);
  });

  it("makes the first terminal the default, and no later one unless asked", async () => {
    first = await create({ name: "Atlanta", timezone: "America/New_York" });
    expect(first).toMatchObject({
      name: "Atlanta",
      facilityId: null,
      timezone: "America/New_York",
      notes: null,
      isDefault: true,
      archived: false,
      archivedAt: null,
    });
    second = await create({ name: "Dallas", timezone: "America/Chicago", isDefault: false });
    expect(second.isDefault).toBe(false);
    expect(await defaults()).toEqual([first.id]);
  });

  it("moves the default when another terminal is made it", async () => {
    const third = await create({ name: "Charleston", timezone: "America/Chicago", isDefault: true });
    expect(third.isDefault).toBe(true);
    expect(await defaults()).toEqual([third.id]);
    const res = await patch(owner, first.id, { isDefault: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Terminal).isDefault).toBe(true);
    expect(await defaults()).toEqual([first.id]);
    const moved = await t.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.entityKind, "terminal"),
          eq(events.entityId, third.id),
          eq(events.type, "terminal.updated"),
        ),
      );
    expect(moved.map((e) => e.payload)).toContainEqual({
      changed: ["isDefault"],
      before: { isDefault: true },
      after: { isDefault: false },
    });
  });

  it("refuses a name another terminal has, ignoring case", async () => {
    const res = await post(owner, { name: "  atlanta ", timezone: "America/Chicago" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ type: `${PROBLEM}name-taken` });
    const renamed = await patch(owner, second.id, { name: "ATLANTA" });
    expect(renamed.status).toBe(409);
    // Its own name in another case is fine.
    const recased = await patch(owner, second.id, { name: "DALLAS" });
    expect(recased.status).toBe(200);
    expect(((await recased.json()) as Terminal).name).toBe("DALLAS");
  });

  it("never leaves no default, and never archives the default", async () => {
    const unset = await patch(owner, first.id, { isDefault: false });
    expect(unset.status).toBe(409);
    expect(await unset.json()).toMatchObject({ type: `${PROBLEM}default-terminal` });
    const archive = await patch(owner, first.id, { archived: true });
    expect(archive.status).toBe(409);
    expect(await defaults()).toEqual([first.id]);
  });

  it("archives and restores a terminal that is not the default", async () => {
    const res = await patch(owner, second.id, { archived: true });
    expect(res.status).toBe(200);
    const archived = (await res.json()) as Terminal;
    expect(archived.archived).toBe(true);
    expect(archived.archivedAt).toEqual(expect.any(String));
    const active = (await (await get(owner, "/v1/terminals")).json()) as { items: Terminal[] };
    expect(active.items.map((x) => x.id)).not.toContain(second.id);
    const gone = (await (await get(owner, "/v1/terminals?archived=true")).json()) as { items: Terminal[] };
    expect(gone.items.map((x) => x.id)).toEqual([second.id]);
    // An archived terminal cannot become the default.
    const promote = await patch(owner, second.id, { isDefault: true });
    expect(promote.status).toBe(409);
    const restored = await patch(owner, second.id, { archived: false, notes: "back\nagain" });
    expect(await restored.json()).toMatchObject({ archived: false, archivedAt: null, notes: "back\nagain" });
  });

  it("is at an active facility when one is named, and can leave it", async () => {
    const [yard] = await t.db
      .insert(facility)
      .values({
        name: "Atlanta yard",
        addressLine1: "1 Main St",
        city: "Atlanta",
        state: "GA",
        createdBy: first.createdBy as string,
      })
      .returning();
    if (!yard) throw new Error("no facility");
    const placed = await patch(owner, first.id, { facilityId: yard.id.toUpperCase() });
    expect(await placed.json()).toMatchObject({ facilityId: yard.id });
    const unknown = await patch(owner, first.id, { facilityId: "00000000-0000-7000-8000-000000000000" });
    expect(unknown.status).toBe(409);
    expect(await unknown.json()).toMatchObject({ type: `${PROBLEM}facility-unavailable` });
    await t.db.update(facility).set({ archivedAt: new Date() }).where(eq(facility.id, yard.id));
    const archived = await post(owner, { name: "Archived yard", timezone: "UTC", facilityId: yard.id });
    expect(archived.status).toBe(409);
    expect((await patch(owner, first.id, { facilityId: "nope" })).status).toBe(400);
    const left = await patch(owner, first.id, { facilityId: null });
    expect(await left.json()).toMatchObject({ facilityId: null });
  });

  it("clears an optional field with null, and writes nothing for a patch that changes nothing", async () => {
    await patch(owner, first.id, { notes: "gate code 1234" });
    const cleared = await patch(owner, first.id, { notes: null });
    expect(await cleared.json()).toMatchObject({ notes: null });
    const count = async () => (await t.db.select().from(events).where(eq(events.entityId, first.id))).length;
    const before = await count();
    const same = await patch(owner, first.id, { name: "Atlanta", isDefault: true });
    expect(same.status).toBe(200);
    expect(await count()).toBe(before);
  });

  it("validates its fields", async () => {
    const cases: unknown[] = [
      {},
      { name: "No zone" },
      { name: "No zone, no facility", facilityId: null },
      { name: "", timezone: "UTC" },
      { name: "x".repeat(201), timezone: "UTC" },
      { name: "Bad\u0000name", timezone: "UTC" },
      { name: "Zone", timezone: "Mars/Olympus" },
      { name: "Extra", timezone: "UTC", color: "red" },
    ];
    for (const body of cases) {
      const res = await post(owner, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await patch(owner, first.id, { archived: "yes" })).status).toBe(400);
    expect((await patch(owner, first.id, { timezone: null })).status).toBe(400);
  });

  it("answers 404 for an id that is not a terminal's", async () => {
    expect((await get(owner, "/v1/terminals/not-a-uuid")).status).toBe(404);
    expect((await get(owner, "/v1/terminals/00000000-0000-7000-8000-000000000000")).status).toBe(404);
    expect((await patch(owner, "00000000-0000-7000-8000-000000000000", { notes: "x" })).status).toBe(404);
    const one = await get(owner, `/v1/terminals/${first.id.toUpperCase()}`);
    expect(one.status).toBe(200);
  });

  it("records an event for each change, seen by terminals:read only", async () => {
    const created = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, first.id), eq(events.type, "terminal.created")));
    expect(created).toHaveLength(1);
    expect(created[0]?.payload).toEqual({ name: "Atlanta", isDefault: true });
    const seen = (await (await get(dispatcher, "/v1/events?entityKind=terminal")).json()) as {
      items: unknown[];
    };
    expect(seen.items.length).toBeGreaterThan(0);
    const reader = (await accessTokenFor(t, "tm-owner", [SCOPE.eventsRead])).headers;
    const hidden = (await (await get(reader, "/v1/events?entityKind=terminal")).json()) as {
      items: unknown[];
    };
    expect(hidden.items).toEqual([]);
  });

  it("replays a create with the same Idempotency-Key", async () => {
    const key = { "idempotency-key": "tm-create-1" };
    const a = await post(owner, { name: "Savannah", timezone: "UTC" }, key);
    const b = await post(owner, { name: "Savannah", timezone: "UTC" }, key);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(((await b.json()) as Terminal).id).toBe(((await a.json()) as Terminal).id);
  });

  it("pages the list in creation order", async () => {
    const one = (await (await get(owner, "/v1/terminals?limit=1&archived=any")).json()) as {
      items: Terminal[];
      nextCursor: string;
    };
    expect(one.items.map((x) => x.id)).toEqual([first.id]);
    const two = (await (
      await get(owner, `/v1/terminals?limit=1&archived=any&cursor=${one.nextCursor}`)
    ).json()) as {
      items: Terminal[];
    };
    expect(two.items.map((x) => x.id)).toEqual([second.id]);
  });
});

describe("the first terminals, created at once", () => {
  it("get exactly one default", async () => {
    const fresh = await testApp();
    try {
      await createUser(fresh, { username: "tm-race", password: PASSWORD, roles: ["owner"] });
      const h = (await accessTokenFor(fresh, "tm-race")).headers;
      const made = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          fresh.app.request("/v1/terminals", {
            method: "POST",
            headers: { ...h, ...json },
            body: JSON.stringify({ name: `Race ${i}`, timezone: "UTC" }),
          }),
        ),
      );
      expect(made.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
      const rows = await fresh.db.select().from(terminal).where(eq(terminal.isDefault, true));
      expect(rows).toHaveLength(1);
    } finally {
      await fresh.stop();
    }
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/terminals");
});
