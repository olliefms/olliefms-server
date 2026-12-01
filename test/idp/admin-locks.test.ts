import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { passkey as passkeyTable } from "../../src/db/schema/auth.js";
import { OWNER_LOCK } from "../../src/idp/ownerProtection.js";
import { setPasswordHashDelay } from "../../src/idp/passwordWork.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { SECRETS } from "../helpers/cli.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// What the account routes hold while they work: no global owner lock for a
// user removing its own passkey, and no lock at all while a new password is
// hashed. Also the names those routes refuse.

let t: TestApp;
let owner: Record<string, string>;
let fleet: { id: string; headers: Record<string, string> };

type Json = Record<string, unknown>;

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await t.app.request(path, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Json };
}

// Whether any transaction holds the owner lock now.
async function ownerLockHeld(): Promise<boolean> {
  const { rows } = await t.pool.query<{ n: string }>(
    `select count(*) as n from pg_locks where locktype = 'advisory' and granted
       and ((classid::bigint << 32) | objid::bigint) = $1::bigint`,
    [OWNER_LOCK],
  );
  return Number(rows[0]?.n) > 0;
}

// Holds the owner lock from another connection until released.
async function holdOwnerLock() {
  const holder = await t.pool.connect();
  await holder.query("begin");
  await holder.query("select pg_advisory_xact_lock($1::bigint)", [OWNER_LOCK]);
  return async () => {
    await holder.query("rollback");
    holder.release();
  };
}

const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms))]);

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "omar", password: SECRETS.first, roles: ["owner"] });
  owner = (await accessTokenFor(t, "omar")).headers;
  const id = (await createUser(t, { username: "fern", password: SECRETS.first, roles: ["fleet_manager"] }))
    .id;
  fleet = { id, headers: (await accessTokenFor(t, "fern")).headers };
});
afterEach(() => {
  setPasswordHashDelay(undefined);
});
afterAll(async () => {
  await t.stop();
});

describe("a user removing its own passkey", () => {
  it("does not wait on the owner lock", async () => {
    // The own-session exemption: a legacy session until it is removed.
    const session = (await signInAs(t, "fern", SECRETS.first)).headers;
    const [row] = await t.db
      .insert(passkeyTable)
      .values({
        userId: fleet.id,
        publicKey: "key",
        credentialID: randomUUID(),
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
      })
      .returning({ id: passkeyTable.id });
    const release = await holdOwnerLock();
    try {
      const own = await within(call("DELETE", `/v1/users/${fleet.id}/credentials/${row?.id}`, session), 3000);
      expect(own).not.toBe("timeout");
      expect((own as { status: number }).status).toBe(204);
      // A missing one too.
      const missing = await within(
        call("DELETE", `/v1/users/${fleet.id}/credentials/${randomUUID()}`, session),
        3000,
      );
      expect((missing as { status: number }).status).toBe(404);
    } finally {
      await release();
    }
  });
});

describe("a new password over the admin API", () => {
  it.each([
    ["set", () => call("POST", `/v1/idp/users/${fleet.id}/password`, owner, { password: SECRETS.second })],
    [
      "created",
      () =>
        call("POST", "/v1/idp/users", owner, {
          username: "hana",
          roles: ["driver"],
          password: SECRETS.third,
        }),
    ],
  ])("is hashed with no owner lock held (%s)", async (_name, request) => {
    const seen: boolean[] = [];
    setPasswordHashDelay(async () => {
      seen.push(await ownerLockHeld());
    });
    const res = await request();
    expect(res.status).toBeLessThan(300);
    expect(seen).toEqual([false]);
  });

  it("is not hashed for a caller the route's scope refuses", async () => {
    const driver = (await createUser(t, { username: "dirk", password: SECRETS.first, roles: ["driver"] })).id;
    const headers = (await accessTokenFor(t, "dirk")).headers;
    let hashed = 0;
    setPasswordHashDelay(async () => {
      hashed++;
    });
    const res = await call("POST", `/v1/idp/users/${driver}/password`, headers, { password: SECRETS.second });
    expect(res.status).toBe(403);
    expect(hashed).toBe(0);
  });
});

describe("names", () => {
  it("refuse a byte order mark, a word joiner and the line and paragraph separators", async () => {
    for (const [i, displayName] of ["A﻿b", "A⁠b", "A b", "A b"].entries()) {
      const res = await call("POST", "/v1/idp/users", owner, {
        username: `sep${i}`,
        roles: ["driver"],
        displayName,
      });
      expect(res.status, JSON.stringify(displayName)).toBe(400);
    }
  });
});
