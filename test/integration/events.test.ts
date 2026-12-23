import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { createEventBus } from "../../src/events/bus.js";
import { writeEvent } from "../../src/events/journal.js";
import { startListener } from "../../src/events/listener.js";
import { registerEventVisibility } from "../../src/events/policy.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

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
let dispatcherH: Record<string, string>;
let ownerId: string;
beforeAll(async () => {
  t = await testApp();
  ownerId = (
    await createUser(t, { username: "olivia.owner", password: "correct horse battery", roles: ["owner"] })
  ).id;
  await createUser(t, { username: "dee.dispatch", password: "correct horse battery", roles: ["dispatcher"] });
  ownerH = (await accessTokenFor(t, "olivia.owner")).headers;
  dispatcherH = (await accessTokenFor(t, "dee.dispatch")).headers;
  registerEventVisibility("widget", (p) => p.kind !== "anonymous" && p.scopes.includes(SCOPE.systemAdmin));
  registerEventVisibility("mixed", (_p, e) => e.entityId !== "hidden");
  registerEventVisibility("sincelist", (p) => p.kind !== "anonymous" && p.scopes.includes(SCOPE.systemAdmin));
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

type SseFrame = { id: string; event: string; data: unknown };

// The shared listener can still be loading an event written by an earlier test
// when this subscriber attaches, so that stale frame may arrive first. Keep
// reading until `accept` matches, bounded by timeoutMs.
async function readSseUntil(
  res: Response,
  accept: (frame: SseFrame) => boolean,
  timeoutMs = 5000,
): Promise<SseFrame> {
  if (!res.body) throw new Error("no response body");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const seen: string[] = [];
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<{ value: undefined; done: true }>((resolve) => {
        timer = setTimeout(() => resolve({ value: undefined, done: true }), Math.max(remaining, 0));
      });
      const { value, done } = await Promise.race([reader.read(), timeout]);
      if (timer) clearTimeout(timer);
      if (done || !value) break;
      buf += dec.decode(value);
      let m: RegExpMatchArray | null;
      // biome-ignore lint/suspicious/noAssignInExpressions: readable loop
      while ((m = buf.match(/id: (\S+)\nevent: (\S+)\ndata: (.+)\n\n/))) {
        buf = buf.slice((m.index ?? 0) + m[0].length);
        if (!m[1] || !m[2] || !m[3]) continue;
        const frame: SseFrame = { id: m[1], event: m[2], data: JSON.parse(m[3]) };
        const entityId = (frame.data as { entityId?: unknown }).entityId;
        seen.push(typeof entityId === "string" ? entityId : frame.id);
        if (accept(frame)) return frame;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  throw new Error(`no matching SSE frame within ${timeoutMs}ms (saw ${seen.join(", ") || "none"})`);
}

async function readAllSse(
  res: Response,
  windowMs: number,
): Promise<Array<{ id: string; event: string; data: unknown }>> {
  if (!res.body) throw new Error("no response body");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const frames: Array<{ id: string; event: string; data: unknown }> = [];
  const deadline = Date.now() + windowMs;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const timeout = new Promise<{ value: undefined; done: true }>((resolve) =>
      setTimeout(() => resolve({ value: undefined, done: true }), Math.max(remaining, 0)),
    );
    const { value, done } = await Promise.race([reader.read(), timeout]);
    if (done || !value) break;
    buf += dec.decode(value);
    let m: RegExpMatchArray | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: readable loop
    while ((m = buf.match(/id: (\S+)\nevent: (\S+)\ndata: (.+)\n\n/))) {
      if (m[1] && m[2] && m[3]) frames.push({ id: m[1], event: m[2], data: JSON.parse(m[3]) });
      buf = buf.slice((m.index ?? 0) + m[0].length);
    }
  }
  await reader.cancel();
  return frames;
}

describe("events", () => {
  it("writes a journal row and lists it", async () => {
    const e = await writeEvent(t.db, {
      type: "widget.poked",
      entityKind: "widget",
      entityId: "w1",
      actor: {
        kind: "token",
        principalId: ownerId,
        label: "user" as const,
        issuer: "builtin",
        subject: ownerId,
        clientId: "client",
        displayName: "owner",
        scopes: [SCOPE.systemAdmin],
        expiresAt: new Date(Date.now() + 3_600_000),
      },
      payload: { times: 2 },
    });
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
    const pending = readSseUntil(res, (frame) => (frame.data as { entityId?: string }).entityId === "w9");
    await writeEvent(t.db, {
      type: "widget.poked",
      entityKind: "widget",
      entityId: "w9",
      actor: {
        kind: "token",
        principalId: ownerId,
        label: "user" as const,
        issuer: "builtin",
        subject: ownerId,
        clientId: "client",
        displayName: "owner",
        scopes: [SCOPE.systemAdmin],
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const frame = await pending;
    expect(frame.event).toBe("widget.poked");
    expect(frame.data).toMatchObject({ entityKind: "widget", entityId: "w9", actorKind: "user" });
    // The payload rides on the frame, as GET /v1/events shows it (review D11).
    expect(frame.data).toHaveProperty("payload");
  });

  it("does not stream to a subscriber the policy denies", async () => {
    const res = await t.app.request("/v1/events/stream?entityKind=widget", { headers: dispatcherH });
    expect(res.status).toBe(200);
    const pending = readOneSse(res, 1500).catch((e) => e);
    await writeEvent(t.db, {
      type: "widget.poked",
      entityKind: "widget",
      entityId: "w10",
      actor: {
        kind: "token",
        principalId: ownerId,
        label: "user" as const,
        issuer: "builtin",
        subject: ownerId,
        clientId: "client",
        displayName: "owner",
        scopes: [SCOPE.systemAdmin],
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    expect(await pending).toBeInstanceOf(Error);
  });

  it("rejects UPDATE and DELETE on events (append-only)", async () => {
    const e = await writeEvent(t.db, {
      type: "widget.poked",
      entityKind: "widget",
      entityId: "w-append-only",
      actor: {
        kind: "token",
        principalId: ownerId,
        label: "user" as const,
        issuer: "builtin",
        subject: ownerId,
        clientId: "client",
        displayName: "owner",
        scopes: [SCOPE.systemAdmin],
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    await expect(t.pool.query("update events set type = $1 where id = $2", ["x", e.id])).rejects.toThrow();
    await expect(t.pool.query("delete from events where id = $1", [e.id])).rejects.toThrow();
  });

  it("rejects TRUNCATE on events (append-only)", async () => {
    await expect(t.pool.query("truncate events")).rejects.toThrow(/append-only/);
  });

  it("replays only matching events after Last-Event-ID", async () => {
    const actor = {
      kind: "token" as const,
      principalId: ownerId,
      label: "user" as const,
      issuer: "builtin",
      subject: ownerId,
      clientId: "client",
      displayName: "owner",
      scopes: [SCOPE.systemAdmin],
      expiresAt: new Date(Date.now() + 3_600_000),
    };
    const e1 = await writeEvent(t.db, {
      type: "widget.poked",
      entityKind: "widget",
      entityId: "w-replay-1",
      actor,
    });
    const e2 = await writeEvent(t.db, {
      type: "widget.poked",
      entityKind: "widget",
      entityId: "w-replay-2",
      actor,
    });
    const res = await t.app.request("/v1/events/stream?entityKind=widget", {
      headers: { ...ownerH, "last-event-id": String(e1.id) },
    });
    expect(res.status).toBe(200);
    const frame = await readOneSse(res);
    expect(frame.id).toBe(String(e2.id));
    expect(frame.data).toMatchObject({ entityId: "w-replay-2" });
  });

  it("filtering never truncates paging: nextCursor reflects the raw page, not the visible one", async () => {
    const actor = {
      kind: "token" as const,
      principalId: ownerId,
      label: "user" as const,
      issuer: "builtin",
      subject: ownerId,
      clientId: "client",
      displayName: "owner",
      scopes: [SCOPE.systemAdmin],
      expiresAt: new Date(Date.now() + 3_600_000),
    };
    await writeEvent(t.db, { type: "m1", entityKind: "mixed", entityId: "a", actor });
    await writeEvent(t.db, { type: "m2", entityKind: "mixed", entityId: "hidden", actor });
    await writeEvent(t.db, { type: "m3", entityKind: "mixed", entityId: "b", actor });
    const list = await (
      await t.app.request("/v1/events?entityKind=mixed&limit=2", { headers: ownerH })
    ).json();
    expect(list.nextCursor).not.toBeNull();
    expect((list.items as Array<{ entityId: string }>).every((i) => i.entityId !== "hidden")).toBe(true);
  });

  it("delivers an event written during replay exactly once, not twice", async () => {
    const actor = {
      kind: "token" as const,
      principalId: ownerId,
      label: "user" as const,
      issuer: "builtin",
      subject: ownerId,
      clientId: "client",
      displayName: "owner",
      scopes: [SCOPE.systemAdmin],
      expiresAt: new Date(Date.now() + 3_600_000),
    };
    const e1 = await writeEvent(t.db, {
      type: "widget.poked",
      entityKind: "widget",
      entityId: "w-race-1",
      actor,
    });
    const streamPromise = t.app.request("/v1/events/stream?entityKind=widget", {
      headers: { ...ownerH, "last-event-id": String(e1.id) },
    });
    const e2 = await writeEvent(t.db, {
      type: "widget.poked",
      entityKind: "widget",
      entityId: "w-race-2",
      actor,
    });
    const res = await streamPromise;
    const frames = await readAllSse(res, 2000);
    const idsForE2 = frames.filter((f) => f.id === String(e2.id));
    expect(idsForE2).toHaveLength(1);
  });

  it("reconnects after its backend connection is killed, and releases the client cleanly on stop", async () => {
    // Use a dedicated pool for this listener instead of the shared t.pool. t.pool already has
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

      const e = await writeEvent(t.db, {
        type: "widget.poked",
        entityKind: "widget",
        entityId: "w-reconnect",
        actor: { kind: "system" },
      });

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

  it("lists only events with id greater than since", async () => {
    const actor = {
      kind: "token" as const,
      principalId: ownerId,
      label: "user" as const,
      issuer: "builtin",
      subject: ownerId,
      clientId: "client",
      displayName: "owner",
      scopes: [SCOPE.systemAdmin],
      expiresAt: new Date(Date.now() + 3_600_000),
    };
    const before = await writeEvent(t.db, {
      type: "mark.set",
      entityKind: "sincelist",
      entityId: "before",
      actor,
    });
    const after = await writeEvent(t.db, {
      type: "mark.set",
      entityKind: "sincelist",
      entityId: "after",
      actor,
    });
    const list = await (
      await t.app.request(`/v1/events?entityKind=sincelist&since=${before.id}`, { headers: ownerH })
    ).json();
    expect((list.items as Array<{ entityId: string }>).map((i) => i.entityId)).toEqual(["after"]);
    expect((list.items as Array<{ id: number }>)[0]?.id).toBe(after.id);
  });

  it("lists newest first, page by page, and refuses a cursor from the other order", async () => {
    registerEventVisibility("newest", () => true);
    for (const entityId of ["n1", "n2", "n3"]) {
      await writeEvent(t.db, { type: "mark.set", entityKind: "newest", entityId, actor: { kind: "system" } });
    }
    const list = async (query: string) => {
      const res = await t.app.request(`/v1/events?entityKind=newest&limit=2${query}`, { headers: ownerH });
      return { status: res.status, body: await res.json() };
    };
    const ids = (body: { items: Array<{ entityId: string }> }) => body.items.map((i) => i.entityId);
    const first = await list("&order=newest");
    const second = await list(`&order=newest&cursor=${first.body.nextCursor}`);
    expect(ids(first.body).length + ids(second.body).length).toBe(3);
    expect([...ids(first.body), ...ids(second.body)]).toEqual(["n3", "n2", "n1"]);
    expect(second.body.nextCursor).toBeNull();
    const oldest = await list("");
    expect(ids(oldest.body)).toEqual(["n1", "n2"]);
    for (const [order, cursor] of [
      ["oldest", first.body.nextCursor],
      ["newest", oldest.body.nextCursor],
    ]) {
      const wrong = await list(`&order=${order}&cursor=${cursor}`);
      expect(wrong.status).toBe(400);
      expect(wrong.body.type).toMatch(/invalid-cursor/);
    }
    // since still bounds it from below.
    const since = (first.body.items as Array<{ id: number }>)[1]?.id;
    expect(ids((await list(`&order=newest&since=${since}`)).body)).toEqual(["n3"]);
    expect((await list("&order=sideways")).status).toBe(400);
  });

  it("HEAD on the stream returns the headers and leaves no subscriber", async () => {
    const baseline = t.eventBus.subscriberCount();
    const live = await t.app.request("/v1/events/stream", { headers: ownerH });
    expect(live.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(t.eventBus.subscriberCount()).toBe(baseline + 1);
    await live.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(t.eventBus.subscriberCount()).toBe(baseline);

    for (let i = 0; i < 3; i++) {
      const head = await t.app.request("/v1/events/stream", { method: "HEAD", headers: ownerH });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toContain("text/event-stream");
      expect(head.headers.get("cache-control")).toContain("no-cache");
      expect(await head.text()).toBe("");
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(t.eventBus.subscriberCount()).toBe(baseline);
  });

  it("rejects an out-of-range since on the list and the stream", async () => {
    for (const path of [
      "/v1/events?since=1e300",
      "/v1/events?since=99999999999999999999",
      "/v1/events/stream?since=1e300",
      "/v1/events/stream?since=99999999999999999999",
    ]) {
      expect((await t.app.request(path, { headers: ownerH })).status).toBe(400);
    }
    const header = await t.app.request("/v1/events/stream", {
      headers: { ...ownerH, "last-event-id": "1e300" },
    });
    expect(header.status).toBe(400);
  });

  it("returns the invalid-cursor problem for a malformed cursor", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    try {
      for (const value of [null, { id: "no" }, { id: "x" }, { id: -1 }, { id: 1.5 }, {}]) {
        const res = await t.app.request(`/v1/events?cursor=${cursor(value)}`, { headers: ownerH });
        expect(res.status).toBe(400);
        expect(res.headers.get("content-type")).toContain("application/problem+json");
        expect(await res.json()).toMatchObject({
          type: "https://olliefms.org/problems/invalid-cursor",
          status: 400,
        });
      }
      const ok = await t.app.request(`/v1/events?cursor=${cursor({ id: 0 })}`, { headers: ownerH });
      expect(ok.status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("logs a rejected notification handler and stays connected", async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 2 });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => {
      rejections.push(err);
    };
    process.on("unhandledRejection", onRejection);
    try {
      const listener = await startListener(pool, () => Promise.reject(new Error("handler failed")));
      await t.pool.query("notify olliefms_events, '7'");
      const logged = await waitFor(
        () => spy.mock.calls.some((call) => String(call[0]).includes("failed to handle notification")),
        3000,
      );
      expect(logged).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rejections).toEqual([]);
      expect(await listener.backendPid()).toBeGreaterThan(0);
      await listener.stop();
    } finally {
      process.off("unhandledRejection", onRejection);
      spy.mockRestore();
      await pool.end();
    }
  });

  it("logs a failed event lookup and leaves the listener up", async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 2 });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => {
      rejections.push(err);
    };
    process.on("unhandledRejection", onRejection);
    const db = {
      query: {
        events: {
          findFirst: () => Promise.reject(new Error("lookup failed")),
        },
      },
    };
    try {
      const bus = await createEventBus(db as never, pool);
      await t.pool.query("notify olliefms_events, '42'");
      const logged = await waitFor(
        () => spy.mock.calls.some((call) => String(call[0]).includes("failed to load event")),
        3000,
      );
      expect(logged).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rejections).toEqual([]);
      await bus.stop();
    } finally {
      process.off("unhandledRejection", onRejection);
      spy.mockRestore();
      await pool.end();
    }
  });
});
