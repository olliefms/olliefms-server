import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetRegistry } from "../../src/actions/registry.js";
import type { Role } from "../../src/auth/roles.js";
import type { Scope } from "../../src/core/auth/scopes.js";
import { idempotencyKeys, user as userTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import { registerWidgetActions, seedWidget, widgets } from "../helpers/widgets.js";

// A stored response was masked for the caller that ran the action. It is replayed
// only to a caller that holds every scope that one held, with the same link.

const PASSWORD = "correct horse battery";
// The action's own scope, plus the two that unmask the widget's gated fields.
const ACT: Scope = "maintenance:delete";
const WIDE: Scope[] = [ACT, "rates:read", "pay:read"];

const links = new Map<string, string>();
let t: TestApp;
let ownerId: string;
beforeAll(async () => {
  resetRegistry();
  registerWidgetActions();
  t = await testApp({}, { driverProfileIdFor: async (userId) => links.get(userId) ?? null });
  ownerId = (await user("olivia.owner", ["owner"])).id;
});
afterAll(async () => {
  await t.stop();
  resetRegistry();
});

const user = (username: string, roles: Role[], extraScopes?: Scope[]) =>
  createUser(t, { username, password: PASSWORD, roles, ...(extraScopes ? { extraScopes } : {}) });

const session = async (username: string, scopes?: Scope[]) =>
  (await signInAs(t, username, PASSWORD, scopes)).headers;

async function apiKey(name: string, scopes: Scope[]): Promise<Record<string, string>> {
  const res = await t.app.request(`/v1/users/${ownerId}/api-keys`, {
    method: "POST",
    headers: { ...(await session("olivia.owner")), "content-type": "application/json" },
    body: JSON.stringify({ name, scopes }),
  });
  expect(res.status).toBe(201);
  const { key } = (await res.json()) as { key: string };
  return { authorization: `Bearer ${key}` };
}

const poke = (widget: string, key: string, headers: Record<string, string>) =>
  t.app.request(`/v1/widgets/${widget}/poke`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ times: 1 }),
  });

async function expectRefused(res: Response) {
  expect(res.status).toBe(422);
  const body = await res.json();
  expect(body).toEqual({
    type: "https://olliefms.org/problems/idempotency-mismatch",
    title: "Idempotency Key Reused",
    status: 422,
    detail: expect.stringContaining("scopes or driver link"),
  });
}

async function expectReplay(res: Response, first: unknown) {
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(first);
}

const pokes = (widget: string) => widgets.get(widget)?.pokes;

async function run(widget: string, key: string, headers: Record<string, string>) {
  const res = await poke(widget, key, headers);
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describe("idempotent replay between sessions of one user", () => {
  it("refuses a narrowed session the full session's response and does not run the action again", async () => {
    seedWidget("s1", ownerId);
    const first = await run("s1", "full-then-narrowed", await session("olivia.owner"));
    expect(first).toMatchObject({ owner: ownerId, secret: "s" });
    await expectRefused(await poke("s1", "full-then-narrowed", await session("olivia.owner", [ACT])));
    expect(pokes("s1")).toBe(1);
  });

  it("replays to a new session with the same access", async () => {
    seedWidget("s2", ownerId);
    const first = await run("s2", "refreshed", await session("olivia.owner"));
    await expectReplay(await poke("s2", "refreshed", await session("olivia.owner")), first);
    expect(pokes("s2")).toBe(1);
  });

  it("refuses a caller demoted since it ran the action", async () => {
    const u = await user("dana.demoted", ["fleet_manager"]);
    const headers = await session("dana.demoted");
    seedWidget("s3", u.id);
    await run("s3", "demoted", headers);
    await t.db
      .update(userTable)
      .set({ roles: ["dispatcher"], extraScopes: [ACT] })
      .where(eq(userTable.id, u.id));
    await expectRefused(await poke("s3", "demoted", headers));
    expect(pokes("s3")).toBe(1);
  });

  it("replays to a caller that has gained scopes, with the response as first recorded", async () => {
    const u = await user("gail.gained", ["dispatcher"], [ACT]);
    const headers = await session("gail.gained");
    seedWidget("s4", u.id);
    const first = await run("s4", "gained", headers);
    expect(first).not.toHaveProperty("secret");
    await t.db
      .update(userTable)
      .set({ roles: ["owner"] })
      .where(eq(userTable.id, u.id));
    await expectReplay(await poke("s4", "gained", headers), first);
    expect(pokes("s4")).toBe(1);
  });

  it("refuses the same session once its driver link differs", async () => {
    const u = await user("lee.linked", ["owner"]);
    const headers = await session("lee.linked");
    seedWidget("s5", u.id);
    links.set(u.id, "driver-1");
    const first = await run("s5", "relinked", headers);
    links.set(u.id, "driver-2");
    await expectRefused(await poke("s5", "relinked", headers));
    links.delete(u.id);
    await expectRefused(await poke("s5", "relinked", headers));
    links.set(u.id, "driver-1");
    await expectReplay(await poke("s5", "relinked", headers), first);
    expect(pokes("s5")).toBe(1);
  });

  it("refuses a caller that has gained a driver link", async () => {
    const u = await user("noa.newlink", ["owner"]);
    const headers = await session("noa.newlink");
    seedWidget("s6", u.id);
    await run("s6", "new-link", headers);
    links.set(u.id, "driver-3");
    await expectRefused(await poke("s6", "new-link", headers));
    expect(pokes("s6")).toBe(1);
  });
});

describe("idempotent replay between API keys of one user", () => {
  it("refuses a narrower key and does not run the action again", async () => {
    seedWidget("k1", ownerId);
    const first = await run("k1", "keys-narrower", await apiKey("broad", WIDE));
    expect(first).toMatchObject({ owner: ownerId, secret: "s" });
    await expectRefused(await poke("k1", "keys-narrower", await apiKey("narrow", [ACT])));
    expect(pokes("k1")).toBe(1);
  });

  it("replays to a key with the same scopes or more", async () => {
    seedWidget("k2", ownerId);
    const first = await run("k2", "keys-broader", await apiKey("first", WIDE));
    const same = await apiKey("same", [...WIDE].reverse());
    const broader = await apiKey("broader", [...WIDE, "me:read"]);
    await expectReplay(await poke("k2", "keys-broader", same), first);
    await expectReplay(await poke("k2", "keys-broader", broader), first);
    expect(pokes("k2")).toBe(1);
  });
});

describe("the recorded caller", () => {
  const stored = (key: string) => t.db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, key));
  const row = (key: string, widget: string, createdAt: Date) => ({
    key,
    principalId: `principal:${ownerId}`,
    method: "POST",
    path: `/v1/widgets/${widget}/poke`,
    status: 200,
    body: { id: widget, pokes: 999, secret: "s" },
    createdAt,
  });

  it("holds the effective scopes, sorted, and the driver link", async () => {
    seedWidget("r1", ownerId);
    await run("r1", "recorded", await session("olivia.owner", ["rates:read", ACT, "pay:read"]));
    const [saved] = await stored("recorded");
    expect(saved?.principalFingerprint).toEqual({
      scopes: ["maintenance:delete", "pay:read", "rates:read"],
      driverProfileId: null,
    });
  });

  it("refuses a stored response that records no caller", async () => {
    seedWidget("r2", ownerId);
    await t.db.insert(idempotencyKeys).values(row("unrecorded", "r2", new Date()));
    await expectRefused(await poke("r2", "unrecorded", await session("olivia.owner")));
    expect(pokes("r2")).toBe(0);
  });

  it("replaces the caller when a stale key is claimed again", async () => {
    seedWidget("r3", ownerId);
    await t.db.insert(idempotencyKeys).values({
      ...row("reclaimed", "r3", new Date(Date.now() - 25 * 60 * 60 * 1000)),
      principalFingerprint: { scopes: [ACT], driverProfileId: null },
    });
    const first = await run("r3", "reclaimed", await session("olivia.owner", WIDE));
    // The old record named the action scope only. Kept, it would let this replay.
    await expectRefused(await poke("r3", "reclaimed", await session("olivia.owner", [ACT])));
    await expectReplay(await poke("r3", "reclaimed", await session("olivia.owner", WIDE)), first);
    expect(pokes("r3")).toBe(1);
  });
});
