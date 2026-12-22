import { asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { registerAction, resetRegistry } from "../../src/actions/registry.js";
import { TRUCK_DEVICE_SCOPES } from "../../src/core/auth/deviceScopes.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import {
  adminAudit,
  authFailure,
  deviceCredential,
  device as deviceTable,
  events,
  principal as principalTable,
} from "../../src/db/schema/index.js";
import { writeEvent } from "../../src/events/journal.js";
import type { Role } from "../../src/idp/roles.js";
import { uuidv7 } from "../../src/ids.js";
import { fields, internal } from "../../src/policy/present.js";
import { ALLOW } from "../../src/policy/types.js";
import { type TestApp, testApp } from "../helpers/app.js";
import {
  DEVICE_SECRET_SHAPE,
  DEVICE_TOKEN_SHAPE,
  enrol,
  enrolRequest,
  seedCredential,
  seedDevice,
  seedTruck,
  sha256Hex,
  unlock,
  unlockRequest,
} from "../helpers/devices.js";
import { createUser, onWire } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const BUNDLE_WIRE = onWire(TRUCK_DEVICE_SCOPES);

type H = Record<string, string>;
type Note = { id: string };

let t: TestApp;
let ownerH: H;
let ownerId: string;
const logged: string[] = [];

beforeAll(async () => {
  resetRegistry();
  // An action a device may post: it needs a scope of the truck bundle.
  registerAction<Note, Record<string, never>, Note>({
    resource: "notes",
    name: "touch",
    scope: SCOPE.positionsWriteSelf,
    summary: "Touch a note",
    input: z.object({}),
    output: z.object({ id: z.string() }),
    mcp: { name: "touch_note", description: "Touch a note." },
    policy: {
      listFilter: () => null,
      canRead: (p) => p.kind !== "anonymous",
      fieldMask: () => fields<Note>()("id"),
      canAct: () => ALLOW,
    },
    load: async (_ctx, id) => internal({ id }),
    handler: async (ctx, row) => {
      await writeEvent(ctx.tx, {
        type: "note.touched",
        entityKind: "note",
        entityId: row.id,
        actor: ctx.principal,
      });
      return row;
    },
  });
  t = await testApp();
  ownerId = (await createUser(t, { username: "ops", password: PASSWORD, roles: ["owner"] })).id;
  ownerH = (await accessTokenFor(t, "ops")).headers;
  // Every line the server logs, so a secret or token can be looked for in it.
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
});

afterAll(async () => {
  vi.restoreAllMocks();
  await t?.stop();
});

afterEach(() => {
  for (const line of logged) {
    expect(line).not.toMatch(/olldv_/);
  }
});

let people = 0;
async function person(roles: Role[], extraScopes?: Scope[], narrow?: Scope[]) {
  const username = `person${++people}`;
  const { id } = await createUser(t, {
    username,
    password: PASSWORD,
    roles,
    ...(extraScopes ? { extraScopes } : {}),
  });
  const { headers } = await accessTokenFor(t, username, narrow);
  return { id, headers: headers as H };
}

async function problem(res: Response, status: number, slug: string) {
  const body = (await res.json()) as Record<string, unknown>;
  expect({ status: res.status, type: body.type }).toEqual({ status, type: `${PROBLEM}${slug}` });
  return body;
}

const post = (path: string, headers: H, init: RequestInit = {}) =>
  t.app.request(path, { method: "POST", ...init, headers: { ...headers, ...(init.headers as H) } });
const get = (path: string, headers: H = {}) => t.app.request(path, { headers });
const me = (headers: H) => get("/v1/me", headers);
const deviceCount = async () => (await t.db.select().from(deviceTable)).length;

describe("enrolling a device", () => {
  it("enrols for a truck: the secret once, its hash stored, the truck bundle and a device principal", async () => {
    const truckId = await seedTruck(t.db);
    const res = await enrolRequest(t, ownerH, { truckId, name: "Cab tablet" });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { device: Record<string, unknown>; secret: string };
    expect(Object.keys(body).sort()).toEqual(["device", "secret"]);
    expect(body.secret).toMatch(DEVICE_SECRET_SHAPE);
    expect(body.device).toMatchObject({
      truckId,
      name: "Cab tablet",
      status: "active",
      scopes: BUNDLE_WIRE,
      enrolledBy: ownerId,
      secretRotatedAt: null,
      lastUnlockAt: null,
      revokedAt: null,
    });
    const id = body.device.id as string;
    const [row] = await t.db.select().from(deviceTable).where(eq(deviceTable.id, id));
    expect(row?.secretHash).toBe(sha256Hex(body.secret));
    expect(row?.scopes).toEqual([...TRUCK_DEVICE_SCOPES]);
    expect(JSON.stringify(row)).not.toContain(body.secret);
    const [principal] = await t.db.select().from(principalTable).where(eq(principalTable.id, id));
    expect(principal).toMatchObject({
      kind: "device",
      issuer: "device",
      subject: id,
      status: "active",
      displayName: "Cab tablet",
      email: null,
    });
  });

  it("lets a fleet manager enrol", async () => {
    const fleet = await person(["fleet_manager"]);
    expect((await enrolRequest(t, fleet.headers)).status).toBe(201);
  });

  it.each([["dispatcher"], ["driver"]] as const)(
    "refuses a %s with 403 naming devices:write and writes nothing",
    async (role) => {
      const caller = await person([role]);
      const before = await deviceCount();
      const body = await problem(await enrolRequest(t, caller.headers), 403, "insufficient_scope");
      expect(body.requiredScope).toBe("olliefms:devices:write");
      expect(await deviceCount()).toBe(before);
    },
  );

  it("refuses an enroller that lacks part of the bundle, naming the first missing scope", async () => {
    // Everything of the bundle but stops:read:self, and devices:write.
    const partial = TRUCK_DEVICE_SCOPES.filter((s) => s !== SCOPE.stopsReadSelf);
    const caller = await person([], [SCOPE.devicesWrite, ...partial]);
    const before = await deviceCount();
    const body = await problem(await enrolRequest(t, caller.headers), 403, "insufficient_scope");
    expect(body.requiredScope).toBe("olliefms:stops:read:self");
    expect(await deviceCount()).toBe(before);
    const none = await person([], [SCOPE.devicesWrite]);
    const first = await problem(await enrolRequest(t, none.headers), 403, "insufficient_scope");
    expect(first.requiredScope).toBe("olliefms:me:read");
  });

  it("lets a plain scope cover its :self form in the bundle", async () => {
    const plain = [
      SCOPE.devicesWrite,
      SCOPE.meRead,
      SCOPE.loadsRead,
      SCOPE.tripsRead,
      SCOPE.stopsRead,
      SCOPE.stopsWrite,
      SCOPE.checkCallsRead,
      SCOPE.checkCallsWrite,
      SCOPE.assetsWrite,
      SCOPE.positionsWrite,
      SCOPE.blobsRead,
      SCOPE.blobsWrite,
      SCOPE.maintenanceRead,
      SCOPE.maintenanceWrite,
      SCOPE.hosRead,
      SCOPE.hosWrite,
      SCOPE.scaleTicketsRead,
      SCOPE.scaleTicketsWrite,
    ];
    const caller = await person([], plain);
    const res = await enrolRequest(t, caller.headers);
    expect(res.status).toBe(201);
    expect(((await res.json()) as { device: { scopes: string[] } }).device.scopes).toEqual(BUNDLE_WIRE);
  });

  it("bounds a narrowed session by what it narrowed to", async () => {
    const narrowed = await person(["owner"], undefined, [SCOPE.devicesWrite, SCOPE.meRead]);
    const body = await problem(await enrolRequest(t, narrowed.headers), 403, "insufficient_scope");
    expect(body.requiredScope).toBe("olliefms:loads:read:self");
  });

  it("refuses an Idempotency-Key with 400, so no secret is ever stored for a replay", async () => {
    const before = await deviceCount();
    const res = await post("/v1/devices", ownerH, {
      headers: { "content-type": "application/json", "idempotency-key": "k-enrol" },
      body: JSON.stringify({ truckId: uuidv7(), name: "tablet" }),
    });
    await problem(res, 400, "validation");
    expect(await deviceCount()).toBe(before);
    expect((await t.db.execute(sql`select count(*)::int as n from idempotency_keys`)).rows).toEqual([
      { n: 0 },
    ]);
  });

  it.each([
    [{ truckId: uuidv7(), name: "tablet", pin: "4821" }],
    [{ truckId: uuidv7(), name: "tablet", scopes: ["olliefms:assets:write"] }],
    [{ truckId: uuidv7(), name: "tablet", platform: "ios" }],
    [{ truckId: "truck-7", name: "tablet" }],
    [{ truckId: uuidv7() }],
    [{ truckId: uuidv7(), name: "" }],
    [{ name: "tablet" }],
  ])("rejects the body %j with 400 and enrols nothing", async (body) => {
    const before = await deviceCount();
    await problem(await enrolRequest(t, ownerH, body), 400, "validation");
    expect(await deviceCount()).toBe(before);
  });

  it("is refused to anyone signed out", async () => {
    expect((await enrolRequest(t, {})).status).toBe(401);
  });
});

describe("a device's truck", () => {
  const patchTruck = (id: string, body: Record<string, unknown>) =>
    t.app.request(`/v1/trucks/${id}`, {
      method: "PATCH",
      headers: { ...ownerH, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("must exist: an unknown truck is refused with 409 asset-unavailable and nothing is written", async () => {
    const before = await deviceCount();
    const principals = (await t.db.select().from(principalTable)).length;
    const body = await problem(
      await enrolRequest(t, ownerH, { truckId: uuidv7(), name: "tablet" }),
      409,
      "asset-unavailable",
    );
    expect(body.detail).toMatch(/^No truck has the id /);
    expect(await deviceCount()).toBe(before);
    expect((await t.db.select().from(principalTable)).length).toBe(principals);
    const [row] = await t.db
      .select()
      .from(adminAudit)
      .where(eq(adminAudit.command, "device enrol"))
      .orderBy(sql`${adminAudit.id} desc`)
      .limit(1);
    expect(row).toMatchObject({ result: "refused", detail: { refusal: "asset-unavailable" } });
  });

  it("must not be archived, but may be out of service", async () => {
    const archived = await seedTruck(t.db, { archived: true });
    const body = await problem(
      await enrolRequest(t, ownerH, { truckId: archived, name: "tablet" }),
      409,
      "asset-unavailable",
    );
    expect(body.detail).toBe("The truck is archived; restore it first");
    expect((await patchTruck(archived, { archived: false })).status).toBe(200);
    expect((await enrolRequest(t, ownerH, { truckId: archived, name: "tablet" })).status).toBe(201);

    const inShop = await seedTruck(t.db);
    expect((await patchTruck(inShop, { outOfService: true, outOfServiceReason: "brakes" })).status).toBe(200);
    expect((await enrolRequest(t, ownerH, { truckId: inShop, name: "tablet" })).status).toBe(201);
  });

  it("takes the truck id in any case", async () => {
    const truckId = await seedTruck(t.db);
    const { device } = await enrol(t, ownerH, { truckId: truckId.toUpperCase(), name: "tablet" });
    expect(device.truckId).toBe(truckId);
  });

  it("cannot be archived while one of its devices is unrevoked, and can once they are revoked", async () => {
    const truckId = await seedTruck(t.db);
    const a = await enrol(t, ownerH, { truckId, name: "a" });
    const b = await enrol(t, ownerH, { truckId, name: "b" });
    await post(`/v1/devices/${a.device.id}/revoke`, ownerH);
    const body = await problem(await patchTruck(truckId, { archived: true }), 409, "asset-in-use");
    expect(body.detail).toBe("The truck has devices that are not revoked; revoke them first");
    await post(`/v1/devices/${b.device.id}/revoke`, ownerH);
    expect((await patchTruck(truckId, { archived: true })).status).toBe(200);
  });

  it("counts a device whose principal is disabled as unrevoked: it could be enabled again", async () => {
    const truckId = await seedTruck(t.db);
    const { device } = await enrol(t, ownerH, { truckId, name: "a" });
    await t.db.update(principalTable).set({ status: "disabled" }).where(eq(principalTable.id, device.id));
    await problem(await patchTruck(truckId, { archived: true }), 409, "asset-in-use");
  });

  it("cannot be deleted once it has had a device, even a revoked one", async () => {
    const truckId = await seedTruck(t.db);
    const { device } = await enrol(t, ownerH, { truckId, name: "a" });
    await post(`/v1/devices/${device.id}/revoke`, ownerH);
    const res = await t.app.request(`/v1/trucks/${truckId}`, { method: "DELETE", headers: ownerH });
    const body = await problem(res, 409, "asset-in-use");
    expect(body.detail).toBe(
      "The truck has history (a seat, a hitch, a device or a trip); archive it instead",
    );
  });

  it("is enforced by the database: a device row cannot name a missing truck", async () => {
    const { device } = await enrol(t, ownerH);
    await expect(
      t.db.update(deviceTable).set({ truckId: uuidv7() }).where(eq(deviceTable.id, device.id)),
    ).rejects.toMatchObject({ cause: { code: "23503" } });
  });
});

describe("unlocking a device", () => {
  it("exchanges the secret for a short olldv_ bearer that resolves to the device", async () => {
    const truckId = await seedTruck(t.db);
    const { device, secret } = await enrol(t, ownerH, { truckId, name: "Unit 12" });
    const started = Date.now();
    const res = await unlockRequest(t.app, device.id, { secret });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { token: string; expiresAt: string };
    expect(Object.keys(body).sort()).toEqual(["expiresAt", "token"]);
    expect(body.token).toMatch(DEVICE_TOKEN_SHAPE);
    const expires = Date.parse(body.expiresAt);
    expect(expires).toBeGreaterThanOrEqual(started + 60 * 60_000 - 1000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 60 * 60_000 + 1000);
    // Only the token's hash is stored.
    const rows = await t.db.select().from(deviceCredential).where(eq(deviceCredential.deviceId, device.id));
    expect(rows.map((r) => r.tokenHash)).toEqual([sha256Hex(body.token)]);
    expect(JSON.stringify(rows)).not.toContain(body.token);
    const [row] = await t.db.select().from(deviceTable).where(eq(deviceTable.id, device.id));
    expect(row?.lastUnlockAt).not.toBeNull();

    const who = await me({ authorization: `Bearer ${body.token}` });
    expect(who.status).toBe(200);
    expect(await who.json()).toEqual({
      id: device.id,
      displayName: "Unit 12",
      kind: "device",
      scopes: BUNDLE_WIRE,
      scopePrefix: "olliefms:",
      driverProfileId: null,
      expiresAt: new Date(expires).toISOString(),
      issuer: null,
      truck: { id: truckId },
      roster: [],
      preferences: {
        timeZone: null,
        distanceUnit: null,
        language: null,
        effectiveTimeZone: "UTC",
        effectiveTimeZoneSource: "default",
      },
    });
  });

  it("has no PIN: a body with any other field is refused with 400", async () => {
    const { device, secret } = await enrol(t, ownerH);
    await problem(await unlockRequest(t.app, device.id, { secret, pin: "4821" }), 400, "validation");
    await problem(await unlockRequest(t.app, device.id, {}), 400, "validation");
    expect((await unlockRequest(t.app, device.id, "not json")).status).toBe(400);
  });

  it("answers unknown, wrong, revoked and disabled alike, with one 401", async () => {
    const good = await enrol(t, ownerH);
    const revoked = await enrol(t, ownerH);
    expect((await post(`/v1/devices/${revoked.device.id}/revoke`, ownerH)).status).toBe(200);
    const disabled = await enrol(t, ownerH);
    expect((await post(`/v1/principals/${disabled.device.id}/disable`, ownerH)).status).toBe(200);
    const cases: Array<[string, string]> = [
      [uuidv7(), good.secret],
      [good.device.id, "wrong"],
      // One character off: never the secret itself, whatever its last character.
      [good.device.id, `${good.secret.slice(0, -1)}${good.secret.endsWith("A") ? "B" : "A"}`],
      [good.device.id, good.secret.toUpperCase()],
      [revoked.device.id, revoked.secret],
      [disabled.device.id, disabled.secret],
      ["not-a-uuid", good.secret],
    ];
    const answers = [];
    for (const [id, secret] of cases) {
      const res = await unlockRequest(t.app, id, { secret });
      answers.push({
        status: res.status,
        challenge: res.headers.get("www-authenticate"),
        body: await res.json(),
      });
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]).toMatchObject({
      status: 401,
      challenge: null,
      body: { type: `${PROBLEM}unauthorized` },
    });
    expect(
      await t.db.select().from(deviceCredential).where(eq(deviceCredential.deviceId, good.device.id)),
    ).toEqual([]);
  });

  it("has no lockout: many wrong secrets in a row leave the right one working and no limiter row", async () => {
    const { device, secret } = await enrol(t, ownerH);
    for (let i = 0; i < 25; i++) {
      expect((await unlockRequest(t.app, device.id, { secret: `wrong-${i}` })).status).toBe(401);
    }
    expect((await unlockRequest(t.app, device.id, { secret })).status).toBe(200);
    expect(await t.db.select().from(authFailure)).toEqual([]);
  });

  it("ignores any bearer it is sent", async () => {
    const { device, secret } = await enrol(t, ownerH);
    for (const authorization of [
      "Bearer olldv_garbage",
      "Bearer olld_garbage",
      "Bearer a.b.c",
      ownerH.authorization as string,
    ]) {
      expect((await unlockRequest(t.app, device.id, { secret }, { authorization })).status).toBe(200);
    }
  });

  it("caps the body as the other public auth routes do", async () => {
    const { device } = await enrol(t, ownerH);
    const res = await unlockRequest(t.app, device.id, { secret: "x".repeat(70 * 1024) });
    await problem(res, 413, "payload-too-large");
  });

  it("prunes the device's expired credentials, and only its own", async () => {
    const a = await enrol(t, ownerH);
    const b = await enrol(t, ownerH);
    await seedCredential(t.db, a.device.id, new Date(Date.now() - 1000));
    const live = await seedCredential(t.db, a.device.id, new Date(Date.now() + 60_000));
    await seedCredential(t.db, b.device.id, new Date(Date.now() - 1000));
    const fresh = await unlock(t.app, a.device.id, a.secret);
    const left = await t.db.select().from(deviceCredential).where(eq(deviceCredential.deviceId, a.device.id));
    expect(left.map((r) => r.tokenHash).sort()).toEqual(
      [sha256Hex(live.token), sha256Hex(fresh.token)].sort(),
    );
    expect(
      await t.db.select().from(deviceCredential).where(eq(deviceCredential.deviceId, b.device.id)),
    ).toHaveLength(1);
  });
});

describe("a device bearer", () => {
  it("is refused with 401 invalid_token when unknown, expired, or not olldv_", async () => {
    const { device } = await enrol(t, ownerH);
    const expired = await seedCredential(t.db, device.id, new Date(Date.now() - 1));
    for (const headers of [
      expired.headers,
      { authorization: "Bearer olldv_unknown" },
      { authorization: `Bearer olldv_${"A".repeat(43)}` },
    ]) {
      const res = await me(headers);
      await problem(res, 401, "invalid_token");
      expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    }
    // The removed API keys' prefix is an ordinary invalid token.
    await problem(await me({ authorization: "Bearer olld_abc" }), 401, "invalid_token");
  });

  it("holds exactly its stored scopes: every other scoped route is 403", async () => {
    const { device, secret } = await enrol(t, ownerH);
    const { headers } = await unlock(t.app, device.id, secret);
    for (const [path, scope] of [
      ["/v1/events", "events:read"],
      ["/v1/events/stream", "events:read"],
      ["/v1/devices", "devices:read"],
      [`/v1/devices/${device.id}`, "devices:read"],
      ["/v1/principals", "users:read"],
    ] as const) {
      const body = await problem(await get(path, headers), 403, "insufficient_scope");
      expect(body.requiredScope).toBe(`olliefms:${scope}`);
    }
    // Signed in, so an unknown path is a plain 404.
    expect((await get("/v1/no-such-route", headers)).status).toBe(404);
  });

  it("can never enrol, rotate or revoke, even holding devices:write", async () => {
    const real = await enrol(t, ownerH);
    const realH = (await unlock(t.app, real.device.id, real.secret)).headers;
    await problem(await enrolRequest(t, realH), 403, "insufficient_scope");
    // A device row that claims the management scopes: the kind refuses it.
    const forged = await seedDevice(t.db, {
      enrolledBy: ownerId,
      scopes: [...TRUCK_DEVICE_SCOPES, SCOPE.devicesWrite, SCOPE.devicesRead, SCOPE.assetsWrite],
    });
    const forgedH = (await unlock(t.app, forged.id, forged.secret)).headers;
    const before = await deviceCount();
    await problem(await enrolRequest(t, forgedH), 403, "forbidden");
    expect(await deviceCount()).toBe(before);
    await problem(await post(`/v1/devices/${real.device.id}/rotate-secret`, forgedH), 403, "forbidden");
    await problem(await post(`/v1/devices/${real.device.id}/revoke`, forgedH), 403, "forbidden");
    expect((await me(realH)).status).toBe(200);
  });

  it("is refused where only people belong", async () => {
    const forged = await seedDevice(t.db, {
      enrolledBy: ownerId,
      scopes: [...TRUCK_DEVICE_SCOPES, SCOPE.usersRead, SCOPE.usersWrite],
    });
    const headers = (await unlock(t.app, forged.id, forged.secret)).headers;
    await problem(await get(`/v1/users/${ownerId}/credentials`, headers), 403, "forbidden");
    // The passkey count on the admin user record too (#26).
    await problem(await get(`/v1/idp/users/${ownerId}`, headers), 403, "forbidden");
    await problem(await get("/v1/principals", headers), 403, "forbidden");
    await problem(await post(`/v1/principals/${ownerId}/disable`, headers), 403, "forbidden");
    // /v1/auth is retired for everyone (#18).
    expect((await get("/v1/auth/get-session", headers)).status).toBe(404);
  });

  it("keys idempotency by principal, records the truck, writes events as the device", async () => {
    const { device, secret } = await enrol(t, ownerH);
    const headers = { ...(await unlock(t.app, device.id, secret)).headers, "idempotency-key": "k-device" };
    const touch = () =>
      post("/v1/notes/n1/touch", headers, { body: "{}", headers: { "content-type": "application/json" } });
    expect((await touch()).status).toBe(200);
    const [event] = await t.db.select().from(events).where(eq(events.entityId, "n1"));
    expect(event).toMatchObject({ actorKind: "device", actorId: device.id, onBehalfOfUserId: null });
    const [key] = (
      await t.db.execute<{ principal_id: string; principal_fingerprint: unknown }>(
        sql`select principal_id, principal_fingerprint from idempotency_keys where key = 'k-device'`,
      )
    ).rows;
    expect(key).toEqual({
      principal_id: `principal:${device.id}`,
      principal_fingerprint: {
        scopes: [...TRUCK_DEVICE_SCOPES].sort(),
        driverProfileId: null,
        truckId: device.truckId,
      },
    });
    expect((await touch()).status).toBe(200);
    // The same principal on another truck may not see what was recorded.
    await t.db
      .update(deviceTable)
      .set({ truckId: await seedTruck(t.db) })
      .where(eq(deviceTable.id, device.id));
    await problem(await touch(), 422, "idempotency-mismatch");
    expect((await t.db.select().from(events).where(eq(events.entityId, "n1"))).length).toBe(1);
  });
});

describe("reading devices", () => {
  it("lists with devices:read, by cursor and truck, and never shows a secret or hash", async () => {
    const dispatcher = await person(["dispatcher"]);
    const truckId = await seedTruck(t.db);
    const one = await enrol(t, ownerH, { truckId, name: "first" });
    const two = await enrol(t, ownerH, { truckId, name: "second" });
    await unlock(t.app, one.device.id, one.secret);
    const res = await get(`/v1/devices?truckId=${truckId}&limit=1`, dispatcher.headers);
    expect(res.status).toBe(200);
    const page1 = (await res.json()) as { items: Array<Record<string, unknown>>; nextCursor: string | null };
    expect(page1.items.map((d) => d.id)).toEqual([one.device.id]);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = (await (
      await get(`/v1/devices?truckId=${truckId}&limit=1&cursor=${page1.nextCursor}`, dispatcher.headers)
    ).json()) as { items: Array<Record<string, unknown>>; nextCursor: string | null };
    expect(page2.items.map((d) => d.id)).toEqual([two.device.id]);
    expect(page2.nextCursor).toBeNull();
    const shown = (await (await get(`/v1/devices/${one.device.id}`, dispatcher.headers)).json()) as Record<
      string,
      unknown
    >;
    expect(Object.keys(shown).sort()).toEqual(
      [
        "createdAt",
        "enrolledBy",
        "id",
        "lastUnlockAt",
        "name",
        "revokedAt",
        "scopes",
        "secretRotatedAt",
        "status",
        "truckId",
      ].sort(),
    );
    const text = JSON.stringify([page1, page2, shown]);
    for (const secret of [one.secret, two.secret, sha256Hex(one.secret)]) expect(text).not.toContain(secret);
  });

  it("refuses a driver and answers 404 for an unknown or malformed id", async () => {
    const driver = await person(["driver"]);
    await problem(await get("/v1/devices", driver.headers), 403, "insufficient_scope");
    await problem(await get(`/v1/devices/${uuidv7()}`, ownerH), 404, "not-found");
    await problem(await get("/v1/devices/not-a-uuid", ownerH), 404, "not-found");
    await problem(await get("/v1/devices?cursor=bad", ownerH), 400, "invalid-cursor");
  });
});

describe("rotating a device's secret", () => {
  it("shows the new secret once, ends the old secret and every credential", async () => {
    const { device, secret } = await enrol(t, ownerH);
    const old = await unlock(t.app, device.id, secret);
    const res = await post(`/v1/devices/${device.id}/rotate-secret`, ownerH);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { device: { secretRotatedAt: string | null }; secret: string };
    expect(body.secret).toMatch(DEVICE_SECRET_SHAPE);
    expect(body.secret).not.toBe(secret);
    expect(body.device.secretRotatedAt).not.toBeNull();
    await problem(await me(old.headers), 401, "invalid_token");
    expect((await unlockRequest(t.app, device.id, { secret })).status).toBe(401);
    expect((await me((await unlock(t.app, device.id, body.secret)).headers)).status).toBe(200);
  });

  it("refuses a revoked device, an Idempotency-Key, a dispatcher and an unknown id", async () => {
    const { device } = await enrol(t, ownerH);
    await problem(
      await post(`/v1/devices/${device.id}/rotate-secret`, { ...ownerH, "idempotency-key": "k-rot" }),
      400,
      "validation",
    );
    const dispatcher = await person(["dispatcher"]);
    await problem(
      await post(`/v1/devices/${device.id}/rotate-secret`, dispatcher.headers),
      403,
      "insufficient_scope",
    );
    await problem(await post(`/v1/devices/${uuidv7()}/rotate-secret`, ownerH), 404, "not-found");
    expect((await post(`/v1/devices/${device.id}/revoke`, ownerH)).status).toBe(200);
    const before = await t.db.select().from(deviceTable).where(eq(deviceTable.id, device.id));
    await problem(await post(`/v1/devices/${device.id}/rotate-secret`, ownerH), 409, "device-revoked");
    expect(await t.db.select().from(deviceTable).where(eq(deviceTable.id, device.id))).toEqual(before);
  });
});

describe("revoking a device", () => {
  it("revokes, deletes its credentials and disables its principal at once, idempotently", async () => {
    const { device, secret } = await enrol(t, ownerH);
    const { headers } = await unlock(t.app, device.id, secret);
    const res = await post(`/v1/devices/${device.id}/revoke`, ownerH);
    expect(res.status).toBe(200);
    const shown = (await res.json()) as { status: string; revokedAt: string };
    expect(shown.status).toBe("revoked");
    await problem(await me(headers), 401, "invalid_token");
    expect((await unlockRequest(t.app, device.id, { secret })).status).toBe(401);
    expect(
      await t.db.select().from(deviceCredential).where(eq(deviceCredential.deviceId, device.id)),
    ).toEqual([]);
    const [principal] = await t.db.select().from(principalTable).where(eq(principalTable.id, device.id));
    expect(principal?.status).toBe("disabled");
    const again = (await (await post(`/v1/devices/${device.id}/revoke`, ownerH)).json()) as {
      revokedAt: string;
    };
    expect(again.revokedAt).toBe(shown.revokedAt);
  });

  it("cannot be undone by enabling the device's principal", async () => {
    const { device } = await enrol(t, ownerH);
    await post(`/v1/devices/${device.id}/revoke`, ownerH);
    await problem(await post(`/v1/principals/${device.id}/enable`, ownerH), 409, "device-revoked");
    const [principal] = await t.db.select().from(principalTable).where(eq(principalTable.id, device.id));
    expect(principal?.status).toBe("disabled");
  });

  it("is refused to a dispatcher and answers 404 for an unknown id", async () => {
    const { device } = await enrol(t, ownerH);
    const dispatcher = await person(["dispatcher"]);
    await problem(
      await post(`/v1/devices/${device.id}/revoke`, dispatcher.headers),
      403,
      "insufficient_scope",
    );
    await problem(await post(`/v1/devices/${uuidv7()}/revoke`, ownerH), 404, "not-found");
  });
});

describe("unlocks racing a cut-off", () => {
  // Port of the device-session revoke-during-unlock suite: an unlock in flight
  // never leaves a bearer that outlives the revoke, rotation or disable.
  it.each([
    ["revoke", (id: string) => post(`/v1/devices/${id}/revoke`, ownerH)],
    ["rotation", (id: string) => post(`/v1/devices/${id}/rotate-secret`, ownerH)],
    ["disable", (id: string) => post(`/v1/principals/${id}/disable`, ownerH)],
  ])("leaves no live bearer after a %s that races unlocks", async (_name, cut) => {
    const { device, secret } = await enrol(t, ownerH);
    const unlocks = Array.from({ length: 12 }, () => unlockRequest(t.app, device.id, { secret }));
    const [cutRes, ...answers] = await Promise.all([cut(device.id), ...unlocks]);
    expect(cutRes.status).toBe(200);
    const tokens: string[] = [];
    for (const res of answers) {
      expect([200, 401]).toContain(res.status);
      if (res.status === 200) tokens.push(((await res.json()) as { token: string }).token);
    }
    for (const token of tokens) {
      expect((await me({ authorization: `Bearer ${token}` })).status).toBe(401);
    }
    expect(
      await t.db.select().from(deviceCredential).where(eq(deviceCredential.deviceId, device.id)),
    ).toEqual([]);
  });
});

describe("disabling a device's principal", () => {
  it("cuts the device off at once, deletes its credentials, and enabling it needs a new unlock", async () => {
    const { device, secret } = await enrol(t, ownerH);
    const { headers } = await unlock(t.app, device.id, secret);
    const res = await post(`/v1/principals/${device.id}/disable`, ownerH);
    expect(res.status).toBe(200);
    await problem(await me(headers), 401, "invalid_token");
    expect((await unlockRequest(t.app, device.id, { secret })).status).toBe(401);
    expect((await post(`/v1/principals/${device.id}/enable`, ownerH)).status).toBe(200);
    // The credential from before the disable does not come back.
    await problem(await me(headers), 401, "invalid_token");
    expect((await me((await unlock(t.app, device.id, secret)).headers)).status).toBe(200);
  });
});

describe("what device management records", () => {
  it("writes an admin_audit row per call, with no secret and no event", async () => {
    const eventsBefore = (await t.db.select().from(events)).length;
    const { device, secret } = await enrol(t, ownerH);
    const rotated = (await (await post(`/v1/devices/${device.id}/rotate-secret`, ownerH)).json()) as {
      secret: string;
    };
    await post(`/v1/devices/${device.id}/revoke`, ownerH);
    await post(`/v1/devices/${device.id}/rotate-secret`, ownerH);
    const rows = await t.db
      .select()
      .from(adminAudit)
      .where(eq(adminAudit.target, device.id))
      .orderBy(asc(adminAudit.id));
    expect(rows.map((r) => [r.command, r.result, r.osUser, r.actorPrincipalId])).toEqual([
      ["device enrol", "ok", "(api)", ownerId],
      ["device rotate-secret", "ok", "(api)", ownerId],
      ["device revoke", "ok", "(api)", ownerId],
      ["device rotate-secret", "refused", "(api)", ownerId],
    ]);
    // The program whose token was used, as well as whose it was.
    for (const r of rows) expect(r.actorClientId).toEqual(expect.any(String));
    const text = JSON.stringify(rows);
    for (const value of [secret, rotated.secret, sha256Hex(secret), sha256Hex(rotated.secret)]) {
      expect(text).not.toContain(value);
    }
    expect((await t.db.select().from(events)).length).toBe(eventsBefore);
  });
});

describe("the legacy device sessions", () => {
  it.each([
    ["POST", "/v1/auth/device-sessions"],
    ["POST", "/v1/auth/unlock"],
  ])("%s %s is gone", async (method, path) => {
    const res = await t.app.request(path, {
      method,
      headers: { ...ownerH, "content-type": "application/json" },
      body: JSON.stringify({ deviceName: "x", platform: "ios", pin: "4821" }),
    });
    expect(res.status).toBe(404);
  });

  it("lists no device in a user's credentials", async () => {
    await enrol(t, ownerH);
    const res = await get(`/v1/users/${ownerId}/credentials`, ownerH);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ kind: string }> };
    expect(body.items.every((item) => item.kind === "passkey")).toBe(true);
  });

  it("advertises auth.device-credentials, not auth.device-sessions", async () => {
    const { capabilities } = (await (await get("/v1/system/version")).json()) as { capabilities: string[] };
    expect(capabilities).toContain("auth.device-credentials");
    expect(capabilities).not.toContain("auth.device-sessions");
  });
});
