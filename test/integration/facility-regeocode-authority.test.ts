import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { toWire } from "../../src/core/auth/prefix.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { facility, job, user as userTable } from "../../src/db/schema/index.js";
import { OWNER_LOCK } from "../../src/idp/ownerProtection.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { SECRETS } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { closeGate, GATE_FUNCTION } from "../helpers/oauth.js";
import { accessTokenFor } from "../helpers/tokens.js";

// POST /v1/facilities/{id}/geocode must judge facilities:write on the caller's
// account inside the write's transaction, the same way create, update and
// delete do. These tests fail while the route trusts the access token's scopes
// alone: a token minted before a demotion still clears coordinates and queues
// a geocode. They pass once that judgement and the coordinate clear commit
// together, or not at all.

const PROBLEM = "https://olliefms.org/problems/";
const LAT = 35.1495;
const LNG = -90.049;
// Distinct from the advisory key the admin-authority tests use.
const GATE = 7_401_044;
const ADDRESS = { line1: "1 Main St", city: "Memphis", state: "TN", postalCode: "38103" };

type H = Record<string, string>;

let t: TestApp;
let owner: H;
let fleet: H;
let fleetId: string;
let requiredScope: string;

beforeAll(async () => {
  t = await testApp();
  await t.db.execute(GATE_FUNCTION);
  await createUser(t, { username: "geo-auth-owner", password: SECRETS.first, roles: ["owner"] });
  const made = await createUser(t, {
    username: "geo-auth-fleet",
    password: SECRETS.first,
    roles: ["fleet_manager"],
  });
  fleetId = made.id;
  owner = (await accessTokenFor(t, "geo-auth-owner")).headers;
  // Minted while the account is a fleet manager. Later tests take that role away
  // and keep using this token.
  fleet = (await accessTokenFor(t, "geo-auth-fleet")).headers;
  requiredScope = toWire(SCOPE.facilitiesWrite, t.config.scopePrefix);
});
afterAll(async () => {
  await t?.stop();
});

beforeEach(async () => {
  const restored = await send("PUT", `/v1/idp/users/${fleetId}/roles`, owner, { roles: ["fleet_manager"] });
  expect(restored.status, await restored.clone().text()).toBe(200);
});

const send = (method: string, path: string, h: H, body?: unknown, extra: H = {}) =>
  t.app.request(path, {
    method,
    headers: {
      ...h,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extra,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function place(name: string): Promise<string> {
  const res = await send("POST", "/v1/facilities", owner, {
    name,
    address: ADDRESS,
    lat: LAT,
    lng: LNG,
  });
  expect(res.status, await res.clone().text()).toBe(201);
  const body = (await res.json()) as { id: string; lat: number; geocode: { status: string } };
  expect(body).toMatchObject({ lat: LAT, lng: LNG, geocode: { status: "manual" } });
  return body.id;
}

async function stored(id: string) {
  const [row] = await t.db.select().from(facility).where(eq(facility.id, id));
  const jobs = await t.db
    .select({ id: job.id })
    .from(job)
    .where(eq(job.dedupeKey, `facility.geocode:${id}`));
  return {
    lat: row?.lat ?? null,
    lng: row?.lng ?? null,
    geocodeStatus: row?.geocodeStatus ?? null,
    jobs: jobs.length,
  };
}

const kept = { lat: LAT, lng: LNG, geocodeStatus: "manual", jobs: 0 };

async function demote() {
  const res = await send("PUT", `/v1/idp/users/${fleetId}/roles`, owner, { roles: ["billing"] });
  expect(res.status, await res.clone().text()).toBe(200);
  const [row] = await t.db
    .select({ roles: userTable.roles })
    .from(userTable)
    .where(eq(userTable.id, fleetId));
  expect(row?.roles).toEqual(["billing"]);
}

// The other facility writes already refuse this token. Geocode must too, and
// must not have cleared the coordinates before refusing.
async function expectRefused(res: Response, id: string) {
  const text = await res.clone().text();
  const state = await stored(id);
  expect({ status: res.status, ...state }).toEqual({ status: 403, ...kept });
  expect(JSON.parse(text)).toMatchObject({
    type: `${PROBLEM}insufficient_scope`,
    requiredScope,
  });
}

describe("facility re-geocode after a demotion", () => {
  it("refuses a token minted before facilities:write was taken away, and leaves hand-set coordinates", async () => {
    const id = await place("Hand set");
    await demote();
    // The same token is already refused on the writes that re-check entitlement.
    const patched = await send("PATCH", `/v1/facilities/${id}`, fleet, { notes: "moved" });
    expect(patched.status, await patched.clone().text()).toBe(403);
    const removed = await send("DELETE", `/v1/facilities/${id}`, fleet);
    expect(removed.status, await removed.clone().text()).toBe(403);
    const created = await send("POST", "/v1/facilities", fleet, { name: "Nope", address: ADDRESS });
    expect(created.status, await created.clone().text()).toBe(403);

    await expectRefused(await send("POST", `/v1/facilities/${id}/geocode`, fleet), id);
  });

  it("refuses a new idempotency key the same way, without queueing a geocode", async () => {
    const id = await place("Keyed");
    await demote();
    await expectRefused(
      await send("POST", `/v1/facilities/${id}/geocode`, fleet, undefined, {
        "idempotency-key": "regeocode-after-demotion",
      }),
      id,
    );
  });

  it("does not replay a geocode recorded before the demotion, or run it again", async () => {
    const id = await place("Recorded");
    const key = { "idempotency-key": "regeocode-recorded-before" };
    const first = await send("POST", `/v1/facilities/${id}/geocode`, fleet, undefined, key);
    expect(first.status, await first.clone().text()).toBe(202);
    expect(await stored(id)).toMatchObject({ lat: null, lng: null, geocodeStatus: "pending", jobs: 1 });
    await demote();
    // Put the hand-set coordinates back. A replay returns the old response and
    // leaves them; running the action again clears them. Neither may happen.
    await t.db.delete(job).where(eq(job.dedupeKey, `facility.geocode:${id}`));
    await t.db
      .update(facility)
      .set({ lat: LAT, lng: LNG, geocodeStatus: "manual" })
      .where(eq(facility.id, id));
    await expectRefused(await send("POST", `/v1/facilities/${id}/geocode`, fleet, undefined, key), id);
  });

  it("keeps the entitlement judgement and the coordinate clear in one transaction", async () => {
    const id = await place("Raced");
    await t.db.execute(
      sql.raw(`create trigger regeocode_gate before update on facility for each row
               execute function test_gate(${GATE})`),
    );
    const gate = await closeGate(t.pool, GATE);
    let opened = false;
    const open = async () => {
      if (opened) return;
      opened = true;
      await gate.open();
    };
    const request = send("POST", `/v1/facilities/${id}/geocode`, fleet);
    try {
      await gate.waiting();
      // The update is waiting. A judgement inside this transaction still holds
      // the owner lock, so the demotion waits too. A judgement that already
      // committed, or none, lets the demotion commit before the coordinates change.
      const demotion = send("PUT", `/v1/idp/users/${fleetId}/roles`, owner, { roles: ["billing"] });
      const outcome = await raceDemotion(demotion);
      if (outcome === "blocked") {
        await open();
        const res = await request;
        expect(res.status, await res.clone().text()).toBe(202);
        expect((await demotion).status).toBe(200);
        await t.db.execute(sql.raw("drop trigger if exists regeocode_gate on facility"));
        const later = await place("After the race");
        await expectRefused(await send("POST", `/v1/facilities/${later}/geocode`, fleet), later);
        return;
      }
      expect(outcome.status, await outcome.clone().text()).toBe(200);
      await open();
      await expectRefused(await request, id);
    } finally {
      await open();
      await t.db.execute(sql.raw("drop trigger if exists regeocode_gate on facility"));
    }
  });
});

// "blocked": the demotion is waiting on the owner lock the geocode transaction holds.
// A response: the demotion committed while the coordinate update was still gated.
async function raceDemotion(demotion: Response | Promise<Response>): Promise<"blocked" | Response> {
  let settled: Response | undefined;
  const done = Promise.resolve(demotion).then((res) => {
    settled = res;
    return res;
  });
  const started = Date.now();
  while (Date.now() - started < 4_000) {
    if (settled) return settled;
    const { rows } = await t.pool.query<{ n: number }>(
      `select count(*)::int as n from pg_locks
       where locktype = 'advisory' and not granted and objsubid = 1
         and ((classid::bigint << 32) | objid::bigint) = $1::bigint`,
      [OWNER_LOCK],
    );
    if (Number(rows[0]?.n) > 0) return "blocked";
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await done;
  if (settled) return settled;
  throw new Error("the demotion neither committed nor waited on the owner lock");
}
