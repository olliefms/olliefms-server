import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LAST_SEEN_EVERY_MS, noteSeen } from "../../src/core/auth/directory.js";
import { events, principal as principalTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";

let t: TestApp;
let ownerId: string;
let owner: { authorization: string };
beforeAll(async () => {
  t = await testApp();
  ownerId = (await createUser(t, { username: "olive", password: PASSWORD, roles: ["owner"] })).id;
  owner = (await accessTokenFor(t, "olive")).headers;
});
afterAll(async () => {
  await t.stop();
});

const rowOf = async (id: string) => {
  const [row] = await t.db.select().from(principalTable).where(eq(principalTable.id, id));
  if (!row) throw new Error(`no principal ${id}`);
  return row;
};
const setSeen = (id: string, lastSeenAt: Date | null) =>
  t.db
    .update(principalTable)
    .set({ lastSeenAt, updatedAt: new Date("2026-01-01T00:00:00Z") })
    .where(eq(principalTable.id, id));
const get = async (path: string, headers: Record<string, string> = owner) => t.app.request(path, { headers });
const ago = (ms: number) => new Date(Date.now() - ms);
const recent = (at: Date | null) => at !== null && Math.abs(Date.now() - at.getTime()) < 60_000;

describe("last_seen_at", () => {
  it("is null for a new account, signed in or not, until its first API request", async () => {
    const { id } = await createUser(t, { username: "newcomer", password: PASSWORD, roles: ["driver"] });
    const shown = async (path: string) => (await (await get(path)).json()) as { lastSeenAt: string | null };
    expect((await shown(`/v1/principals/${id}`)).lastSeenAt).toBeNull();
    expect((await shown(`/v1/idp/users/${id}`)).lastSeenAt).toBeNull();
    const { headers } = await accessTokenFor(t, "newcomer");
    expect((await rowOf(id)).lastSeenAt).toBeNull();

    expect((await get("/v1/me", headers)).status).toBe(200);
    const at = (await rowOf(id)).lastSeenAt;
    expect(recent(at)).toBe(true);
    expect((await shown(`/v1/principals/${id}`)).lastSeenAt).toBe(at?.toISOString());
    expect((await shown(`/v1/idp/users/${id}`)).lastSeenAt).toBe(at?.toISOString());
    const list = (await (await get("/v1/idp/users?username=newcomer")).json()) as { items: unknown[] };
    expect(list.items).toEqual([expect.objectContaining({ id, lastSeenAt: at?.toISOString() })]);
  });

  it("is written once the stored time is five minutes old, and not before", async () => {
    const fresh = ago(LAST_SEEN_EVERY_MS - 60_000);
    await setSeen(ownerId, fresh);
    await get("/v1/me");
    expect((await rowOf(ownerId)).lastSeenAt).toEqual(fresh);

    await setSeen(ownerId, ago(LAST_SEEN_EVERY_MS + 1_000));
    await get("/v1/me");
    const row = await rowOf(ownerId);
    expect(recent(row.lastSeenAt)).toBe(true);
    // Being used is not a change to the account.
    expect(row.updatedAt).toEqual(new Date("2026-01-01T00:00:00Z"));
  });

  it("is written by one of the requests that read the same old time", async () => {
    const stale = ago(LAST_SEEN_EVERY_MS * 2);
    await setSeen(ownerId, stale);
    const times = Array.from({ length: 8 }, (_, i) => new Date(Date.now() + i * 1_000));
    await Promise.all(times.map((at) => noteSeen(t.db, { principalId: ownerId, lastSeenAt: stale }, at)));
    const written = (await rowOf(ownerId)).lastSeenAt;
    expect(times).toContainEqual(written);
    // Whoever still holds the old value changes nothing.
    await noteSeen(t.db, { principalId: ownerId, lastSeenAt: stale }, new Date(Date.now() + 60_000));
    expect((await rowOf(ownerId)).lastSeenAt).toEqual(written);
  });

  it("counts a request refused for its scope, and not a refused credential or a public route", async () => {
    const { id } = await createUser(t, { username: "driver.one", password: PASSWORD, roles: ["driver"] });
    const { headers } = await accessTokenFor(t, "driver.one");
    await get("/v1/system/health", headers);
    expect((await rowOf(id)).lastSeenAt).toBeNull();
    expect((await get("/v1/principals", headers)).status).toBe(403);
    expect(recent((await rowOf(id)).lastSeenAt)).toBe(true);

    await setSeen(id, null);
    await t.db.update(principalTable).set({ status: "disabled" }).where(eq(principalTable.id, id));
    expect((await get("/v1/me", headers)).status).toBe(403);
    expect((await rowOf(id)).lastSeenAt).toBeNull();
  });

  it("is recorded for a truck device and shown with its principal", async () => {
    const { device, secret } = await enrol(t, owner);
    const { headers } = await unlock(t.app, device.id, secret);
    expect((await rowOf(device.id)).lastSeenAt).toBeNull();
    expect((await get("/v1/me", headers)).status).toBe(200);
    expect(recent((await rowOf(device.id)).lastSeenAt)).toBe(true);
  });

  it("never waits for a transaction that holds the row", async () => {
    const stale = ago(LAST_SEEN_EVERY_MS * 2);
    for (const strength of ["share", "no key update"] as const) {
      await setSeen(ownerId, stale);
      await t.db.transaction(async (tx) => {
        await tx.select().from(principalTable).where(eq(principalTable.id, ownerId)).for(strength);
        expect((await get("/v1/me")).status).toBe(200);
        expect((await rowOf(ownerId)).lastSeenAt).toEqual(stale);
      });
    }
    await get("/v1/me");
    expect(recent((await rowOf(ownerId)).lastSeenAt)).toBe(true);
  }, 15_000);

  it("refuses no request when it cannot be written, and logs no detail", async () => {
    await setSeen(ownerId, null);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const update = vi.spyOn(t.db, "update").mockImplementationOnce(() => {
      throw new Error("secret detail");
    });
    try {
      expect((await get("/v1/me")).status).toBe(200);
      expect(log.mock.calls).toEqual([["last_seen_at was not recorded: Error"]]);
    } finally {
      update.mockRestore();
      log.mockRestore();
    }
  });

  it("writes no event", async () => {
    await setSeen(ownerId, null);
    const before = await t.db.$count(events);
    await get("/v1/me");
    expect((await rowOf(ownerId)).lastSeenAt).not.toBeNull();
    expect(await t.db.$count(events)).toBe(before);
  });

  it("is shown by the CLI", async () => {
    const at = new Date("2026-02-03T04:05:06.000Z");
    await setSeen(ownerId, at);
    expect((await cli(t, ["user", "show", "olive"])).stdout).toMatch(/last seen\s+2026-02-03T04:05:06\.000Z/);
    expect((await cli(t, ["principal", "show", ownerId])).stdout).toMatch(/last seen\s+2026-02-03T04:05:06/);
    const listed = JSON.parse((await cli(t, ["user", "list", "--json"])).stdout) as {
      users: { id: string; lastSeenAt: string | null }[];
    };
    expect(listed.users.find((u) => u.id === ownerId)?.lastSeenAt).toBe(at.toISOString());
  });
});
