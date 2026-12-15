import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServicePrincipal } from "../../src/core/auth/directory.js";
import { RateLimiter } from "../../src/core/http/limiter.js";
import { registerClient } from "../../src/idp/clients.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// One position insert exists (recordPositions), and POST /v1/positions is its
// only caller. These tests run that route as each caller who can reach it:
// a driver and a truck device (positions:write:self), and a telematics service
// account (positions:write). None of them is given a trip.

const PASSWORD = "placeholder-password";
// The largest batch the route accepts. Repeated with a new timestamp per point.
const BATCH = 1000;
// More than one full batch, packed a millisecond apart, all inside the
// retention window. One sender must not retain this many of them.
const RETAINED_FLOOD_LIMIT = BATCH * 3;

type H = Record<string, string>;

let t: TestApp;
let owner: H;
let backlogDriver: H;
let floodDriver: H;
let device: H;
let integration: H;
let truckId: string;

beforeAll(async () => {
  // The process limiter is the one the server mounts. It does not name this route.
  t = await testApp({}, { limiter: new RateLimiter() });
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
  await createUser(t, { username: "quota-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "quota-backlog", password: PASSWORD, roles: ["driver"] });
  await createUser(t, { username: "quota-flood", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "quota-owner")).headers;
  const backlogPrincipal = await principalOf("quota-backlog");
  const floodPrincipal = await principalOf("quota-flood");
  await ok(send(owner, "POST", "/v1/drivers", { name: "Backlog", principalId: backlogPrincipal }), 201);
  await ok(send(owner, "POST", "/v1/drivers", { name: "Flood", principalId: floodPrincipal }), 201);
  backlogDriver = (await accessTokenFor(t, "quota-backlog")).headers;
  floodDriver = (await accessTokenFor(t, "quota-flood")).headers;
  const deviceTruck = (await ok(send(owner, "POST", "/v1/trucks", { unitNumber: "Q-DEV" }), 201)).id;
  const enrolled = await enrol(t, owner, { name: "Unassigned tablet", truckId: deviceTruck });
  device = (await unlock(t.app, enrolled.device.id, enrolled.secret)).headers;
  truckId = (await ok(send(owner, "POST", "/v1/trucks", { unitNumber: "Q-1" }), 201)).id;
  integration = await serviceHeaders();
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

async function ok(res: Response | Promise<Response>, status = 200): Promise<{ id: string }> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as { id: string };
}

async function principalOf(username: string): Promise<string> {
  const headers = (await accessTokenFor(t, username)).headers;
  const me = await t.app.request("/v1/me", { headers });
  expect(me.status, await me.clone().text()).toBe(200);
  return ((await me.json()) as { id: string }).id;
}

async function serviceHeaders(): Promise<H> {
  const made = await t.db.transaction(async (tx) => {
    const client = await registerClient(tx, "http://localhost:3000", {
      kind: "service",
      name: "Telematics",
      authMethod: "client_secret_basic",
      scopes: ["olliefms:positions:write"],
      description: null,
    });
    await createServicePrincipal(tx, { clientId: client.clientId, name: "Telematics" });
    return client;
  });
  const token = await t.app.request("/idp/oauth2/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${made.clientId}:${made.clientSecret}`).toString("base64")}`,
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      resource: "http://localhost:3000",
    }).toString(),
  });
  expect(token.status, await token.clone().text()).toBe(200);
  const body = (await token.json()) as { access_token: string };
  return { authorization: `Bearer ${body.access_token}` };
}

async function storedFor(headers: H): Promise<number> {
  const me = await t.app.request("/v1/me", { headers });
  expect(me.status).toBe(200);
  const id = ((await me.json()) as { id: string }).id;
  const result = await t.db.execute<{ n: number }>(
    sql`select count(*)::int as n from position where reported_by = ${id}::uuid`,
  );
  return Number(result.rows[0]?.n ?? 0);
}

// No Idempotency-Key: each distinct recordedAt is a new write, not a replay.
function postPositions(headers: H, positions: unknown[]) {
  return send(headers, "POST", "/v1/positions", { positions });
}

function spaced(n: number, stepMs: number, extra: Record<string, unknown> = {}) {
  const start = Date.now() - n * stepMs - 60_000;
  return Array.from({ length: n }, (_, i) => ({
    recordedAt: new Date(start + i * stepMs).toISOString(),
    lat: 35.1,
    lng: -90.05,
    ...extra,
  }));
}

describe("position uploads", () => {
  it("keeps a short, normally spaced history for a driver who has no trip", async () => {
    expect(t.config.positions.retentionDays).toBeGreaterThan(0);
    const positions = spaced(30, 60_000);
    const res = await postPositions(backlogDriver, positions);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ accepted: positions.length, duplicates: 0 });
    expect(await storedFor(backlogDriver)).toBe(positions.length);
  });

  it("does not retain a dense flood from a driver who has no trip", async () => {
    await expectFloodRejected(floodDriver);
  });

  it("does not retain a dense flood from a truck device that has no trip", async () => {
    await expectFloodRejected(device);
  });

  it("does not retain a dense flood from a telematics account naming a truck", async () => {
    await expectFloodRejected(integration, { truckId });
  });
});

// Distinct timestamps a millisecond apart, in batches of the route's maximum,
// all inside the retention window. The rows that land are still younger than
// the retention cutoff, so age-based pruning is not what bounds them.
async function expectFloodRejected(headers: H, extra: Record<string, unknown> = {}) {
  const start = Date.now() - 120_000;
  let stored = 0;
  const attempts: Array<{ status: number; accepted: number | null }> = [];
  for (let batch = 0; batch < 8 && stored < RETAINED_FLOOD_LIMIT; batch++) {
    const positions = Array.from({ length: BATCH }, (_, i) => ({
      recordedAt: new Date(start + batch * BATCH + i).toISOString(),
      lat: 35.1,
      lng: -90.05,
      ...extra,
    }));
    const res = await postPositions(headers, positions);
    let accepted: number | null = null;
    if (res.status === 200) {
      accepted = ((await res.json()) as { accepted: number }).accepted;
    } else {
      await res.text();
    }
    attempts.push({ status: res.status, accepted });
    stored = await storedFor(headers);
  }
  const id = ((await (await t.app.request("/v1/me", { headers })).json()) as { id: string }).id;
  const cutoff = new Date(Date.now() - t.config.positions.retentionDays * 24 * 60 * 60 * 1000);
  const inside = await t.db.execute<{ n: number }>(
    sql`select count(*)::int as n from position
        where reported_by = ${id}::uuid and recorded_at >= ${cutoff.toISOString()}::timestamptz`,
  );
  expect(Number(inside.rows[0]?.n ?? 0), JSON.stringify(attempts)).toBe(stored);
  expect(stored, JSON.stringify(attempts)).toBeLessThan(RETAINED_FLOOD_LIMIT);
}
