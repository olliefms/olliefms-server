import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeEvent } from "../../src/events/journal.js";
import { startListener } from "../../src/events/listener.js";
import { registerEventVisibility } from "../../src/events/policy.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs: number, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return await check();
}

let t: TestApp;
let ownerH: Record<string, string>;
let driverH: Record<string, string>;
let ownerId: string;
beforeAll(async () => {
  t = await testApp();
  ownerId = (
    await createUser(t, { username: "olivia.owner", password: "correct horse battery", roles: ["owner"] })
  ).id;
  await createUser(t, { username: "dan.driver", password: "correct horse battery", roles: ["driver"] });
  ownerH = (await signInAs(t, "olivia.owner", "correct horse battery")).headers;
  driverH = (await signInAs(t, "dan.driver", "correct horse battery")).headers;
  registerEventVisibility(
    "widget",
    (p) => p.kind !== "anonymous" && p.kind !== "device" && p.scopes.includes("*"),
  );
});
afterAll(async () => {
  await t.stop();
});

async function readOneSse(
  res: Response,
  timeoutMs = 5000,
): Promise<{ id: string; event: string; data: unknown }> {
  if (!res.body) throw new Error("no response body");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value);
    const m = buf.match(/id: (\S+)\nevent: (\S+)\ndata: (.+)\n\n/);
    if (m?.[1] && m[2] && m[3]) {
      await reader.cancel();
      return { id: m[1], event: m[2], data: JSON.parse(m[3]) };
    }
  }
  throw new Error("no SSE frame");
}

describe("events", () => {
  it("writes a journal row and lists it", async () => {
    const e = await t.db.transaction((tx) =>
      writeEvent(tx, {
        type: "widget.poked",
        entityKind: "widget",
        entityId: "w1",
        actor: {
          kind: "user",
          userId: ownerId,
          sessionId: "s",
          roles: ["owner"],
          scopes: ["*"],
          scopedDown: false,
        },
        payload: { times: 2 },
      }),
    );
    expect(e.id).toBeGreaterThan(0);
    const list = await (await t.app.request("/v1/events?entityKind=widget", { headers: ownerH })).json();
    expect(list.items[0]).toMatchObject({
      type: "widget.poked",
      entityId: "w1",
      actorKind: "user",
      actorId: ownerId,
    });
  });

  it("streams an envelope to a subscriber the policy allows", async () => {
    const res = await t.app.request("/v1/events/stream?entityKind=widget", { headers: ownerH });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const pending = readOneSse(res);
    await t.db.transaction((tx) =>
      writeEvent(tx, {
        type: "widget.poked",
        entityKind: "widget",
        entityId: "w9",
        actor: {
          kind: "user",
          userId: ownerId,
          sessionId: "s",
          roles: ["owner"],
          scopes: ["*"],
          scopedDown: false,
        },
      }),
    );
    const frame = await pending;
    expect(frame.event).toBe("widget.poked");
    expect(frame.data).toMatchObject({ entityKind: "widget", entityId: "w9", actorKind: "user" });
    expect(frame.data).not.toHaveProperty("payload");
  });

  it("does not stream to a subscriber the policy denies", async () => {
    const res = await t.app.request("/v1/events/stream?entityKind=widget", { headers: driverH });
    const pending = readOneSse(res, 1500).catch((e) => e);
    await t.db.transaction((tx) =>
      writeEvent(tx, {
        type: "widget.poked",
        entityKind: "widget",
        entityId: "w10",
        actor: {
          kind: "user",
          userId: ownerId,
          sessionId: "s",
          roles: ["owner"],
          scopes: ["*"],
          scopedDown: false,
        },
      }),
    );
    expect(await pending).toBeInstanceOf(Error);
  });

  it("rejects UPDATE and DELETE on events (append-only)", async () => {
    const e = await t.db.transaction((tx) =>
      writeEvent(tx, {
        type: "widget.poked",
        entityKind: "widget",
        entityId: "w-append-only",
        actor: {
          kind: "user",
          userId: ownerId,
          sessionId: "s",
          roles: ["owner"],
          scopes: ["*"],
          scopedDown: false,
        },
      }),
    );
    await expect(t.pool.query("update events set type = $1 where id = $2", ["x", e.id])).rejects.toThrow();
    await expect(t.pool.query("delete from events where id = $1", [e.id])).rejects.toThrow();
  });

  it("replays only matching events after Last-Event-ID", async () => {
    const actor = {
      kind: "user" as const,
      userId: ownerId,
      sessionId: "s",
      roles: ["owner"],
      scopes: ["*"],
      scopedDown: false,
    };
    const e1 = await t.db.transaction((tx) =>
      writeEvent(tx, { type: "widget.poked", entityKind: "widget", entityId: "w-replay-1", actor }),
    );
    const e2 = await t.db.transaction((tx) =>
      writeEvent(tx, { type: "widget.poked", entityKind: "widget", entityId: "w-replay-2", actor }),
    );
    const res = await t.app.request("/v1/events/stream?entityKind=widget", {
      headers: { ...ownerH, "last-event-id": String(e1.id) },
    });
    expect(res.status).toBe(200);
    const frame = await readOneSse(res);
    expect(frame.id).toBe(String(e2.id));
    expect(frame.data).toMatchObject({ entityId: "w-replay-2" });
  });

  it("reconnects after its backend connection is killed, and releases the client cleanly on stop", async () => {
    // Use a dedicated pool for this listener instead of the shared t.pool: t.pool already has
    // one client checked out forever for the app's own event bus (created in
    // test/helpers/app.ts), which would make a whole-pool idle/total comparison meaningless.
    const pool = new pg.Pool({ connectionString: t.url, max: 5 });
    try {
      const received: number[] = [];
      const listener = await startListener(pool, (id) => received.push(id));
      const originalPid = await listener.backendPid();

      await t.pool.query("select pg_terminate_backend($1)", [originalPid]);

      const reconnected = await waitFor(async () => {
        try {
          return (await listener.backendPid()) !== originalPid;
        } catch {
          return false;
        }
      }, 5000);
      expect(reconnected).toBe(true);

      const e = await t.db.transaction((tx) =>
        writeEvent(tx, {
          type: "widget.poked",
          entityKind: "widget",
          entityId: "w-reconnect",
          actor: { kind: "system" },
        }),
      );

      const delivered = await waitFor(() => received.includes(e.id), 5000);
      expect(delivered).toBe(true);

      await listener.stop();
      await waitFor(() => pool.waitingCount === 0 && pool.idleCount === pool.totalCount, 2000, 50);
      expect(pool.waitingCount).toBe(0);
      expect(pool.idleCount).toBe(pool.totalCount);
    } finally {
      await pool.end();
    }
  });
});
