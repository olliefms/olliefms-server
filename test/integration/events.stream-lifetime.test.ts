import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Scope } from "../../src/core/auth/scopes.js";
import {
  apikey as apikeyTable,
  deviceSessions,
  events,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { writeEvent } from "../../src/events/journal.js";
import { registerEventVisibility } from "../../src/events/policy.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

const PASSWORD = "correct horse battery";
const HEARTBEAT_MS = 300;
// The re-check starts on the heartbeat. The close is observed after that one
// indexed read, so the budget adds a short allowance for the read and timer
// resolution. A missed tick would take about another heartbeat, which is
// outside this budget. Nothing here sleeps longer than the heartbeat.
const CLOSE_BUDGET_MS = HEARTBEAT_MS + 100;
// One replay page is 500 rows. 600 rows after the cursor is the #6 case
// (101–700) plus the row inserted during that replay.
const REPLAY_PAGE = 500;
// Same cap as LIVE_BUFFER_LIMIT in src/events/stream.ts.
const LIVE_BUFFER_CAP = REPLAY_PAGE;
const BACKLOG = 600;

let t: TestApp;

beforeAll(async () => {
  t = await testApp({}, { sseHeartbeatMs: HEARTBEAT_MS });
  registerEventVisibility("replaygap", (p) => p.kind !== "anonymous" && p.kind !== "device");
  registerEventVisibility("replaylive", (p) => p.kind !== "anonymous" && p.kind !== "device");
  // Rows 101–600 are hidden. 601 and above are visible. Nothing is visible by
  // default; this registration is the test's rule only.
  registerEventVisibility("replayhidden", (_p, e) => Number(e.entityId) >= 601);
});

afterAll(async () => {
  await t.stop();
});

async function user(username: string) {
  const row = await createUser(t, { username, password: PASSWORD, roles: ["owner"] });
  const signed = await signInAs(t, username, PASSWORD);
  return { id: row.id, ...signed };
}

function me(headers: Record<string, string>) {
  return t.app.request("/v1/me", { headers });
}

async function expectClosedWithin(res: Response, startedAt: number) {
  if (!res.body) throw new Error("no response body");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = "";
  let pending: Promise<unknown> | undefined;
  try {
    for (;;) {
      const remaining = CLOSE_BUDGET_MS - (Date.now() - startedAt);
      if (remaining <= 0) break;
      const read = reader.read().then((chunk) => ({ ...chunk, timeout: false as const }));
      pending = read;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        read,
        new Promise<{ done: false; value: undefined; timeout: true }>((resolve) => {
          timer = setTimeout(() => resolve({ done: false, value: undefined, timeout: true }), remaining);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (chunk.timeout) break;
      pending = undefined;
      if (chunk.done) {
        expect(text).not.toContain("event: error");
        expect(Date.now() - startedAt).toBeLessThanOrEqual(CLOSE_BUDGET_MS);
        return;
      }
      if (chunk.value) text += dec.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    await pending?.catch(() => {});
  }
  throw new Error(
    `stream still open ${Date.now() - startedAt}ms after revoke (heartbeat ${HEARTBEAT_MS}, budget ${CLOSE_BUDGET_MS})`,
  );
}

function pullFrames(buf: string): { ids: number[]; rest: string } {
  const ids: number[] = [];
  let rest = buf;
  for (;;) {
    const m = rest.match(/id: (\S+)\nevent: (\S+)\ndata: (.+)\n\n/);
    if (!m || m.index === undefined || !m[1]) break;
    ids.push(Number(m[1]));
    rest = rest.slice(m.index + m[0].length);
  }
  return { ids, rest };
}

async function openStream(headers: Record<string, string>, lastEventId?: string, query?: string) {
  const path = query ? `/v1/events/stream?${query}` : "/v1/events/stream";
  const res = await t.app.request(path, {
    headers: lastEventId === undefined ? headers : { ...headers, "last-event-id": lastEventId },
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  return res;
}

async function collectUntil(res: Response, deadlineMs: number, stop?: (ids: number[]) => boolean) {
  if (!res.body) throw new Error("no response body");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let text = "";
  const ids: number[] = [];
  let ended = false;
  const deadline = Date.now() + deadlineMs;
  let pending: Promise<unknown> | undefined;
  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(deadline - Date.now(), 0);
      const read = reader.read().then((chunk) => ({ ...chunk, timeout: false as const }));
      pending = read;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        read,
        new Promise<{ done: false; value: undefined; timeout: true }>((resolve) => {
          timer = setTimeout(() => resolve({ done: false, value: undefined, timeout: true }), remaining);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (chunk.timeout) break;
      pending = undefined;
      if (chunk.value) {
        const piece = dec.decode(chunk.value, { stream: true });
        text += piece;
        buf += piece;
        const parsed = pullFrames(buf);
        buf = parsed.rest;
        ids.push(...parsed.ids);
      }
      if (chunk.done) {
        ended = true;
        break;
      }
      if (stop?.(ids)) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
    await pending?.catch(() => {});
  }
  return { ids, ended, text };
}

describe("SSE streams end when the principal is revoked", () => {
  it("closes the stream within one heartbeat after the session is revoked", async () => {
    const owner = await user("sse.session");
    const baseline = t.eventBus.subscriberCount();
    const res = await openStream(owner.headers);
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.eventBus.subscriberCount()).toBe(baseline + 1);
    await t.db.delete(sessionTable).where(eq(sessionTable.token, owner.token));
    const started = Date.now();
    await expectClosedWithin(res, started);
    expect(t.eventBus.subscriberCount()).toBe(baseline);
    expect((await me(owner.headers)).status).toBe(401);
    expect((await t.app.request("/v1/events/stream", { headers: owner.headers })).status).toBe(401);
  });

  it("closes the stream within one heartbeat after the device is revoked", async () => {
    const owner = await user("sse.device");
    const enrol = await t.app.request("/v1/auth/device-sessions", {
      method: "POST",
      headers: { ...owner.headers, "content-type": "application/json" },
      body: JSON.stringify({ deviceName: "tablet", platform: "ios", pin: "4821" }),
    });
    expect(enrol.status).toBe(201);
    const device = (await enrol.json()) as { deviceSessionId: string; deviceSecret: string };
    const unlock = await t.app.request("/v1/auth/unlock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceSessionId: device.deviceSessionId,
        deviceSecret: device.deviceSecret,
        pin: "4821",
      }),
    });
    expect(unlock.status).toBe(200);
    const token = ((await unlock.json()) as { token: string }).token;
    const deviceHeaders = { authorization: `Bearer ${token}` };
    const baseline = t.eventBus.subscriberCount();
    const res = await openStream(deviceHeaders);
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.eventBus.subscriberCount()).toBe(baseline + 1);
    // The session row stays. Revoke-by-delete would miss the device branch of
    // streamPrincipalLive and close on a missing session instead.
    await t.db
      .update(deviceSessions)
      .set({ revokedAt: new Date() })
      .where(eq(deviceSessions.id, device.deviceSessionId));
    const [sessionRow] = await t.db
      .select({ id: sessionTable.id })
      .from(sessionTable)
      .where(eq(sessionTable.token, token));
    expect(sessionRow).toBeDefined();
    const started = Date.now();
    await expectClosedWithin(res, started);
    expect(t.eventBus.subscriberCount()).toBe(baseline);
    expect((await me(deviceHeaders)).status).toBe(401);
    expect((await t.app.request("/v1/events/stream", { headers: deviceHeaders })).status).toBe(401);
  });

  it("closes the stream within one heartbeat after the api key is deleted", async () => {
    const owner = await user("sse.apikey");
    const created = await t.app.request(`/v1/users/${owner.id}/api-keys`, {
      method: "POST",
      headers: { ...owner.headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "stream-key" }),
    });
    expect(created.status).toBe(201);
    const key = (await created.json()) as { id: string; key: string };
    const keyHeaders = { authorization: `Bearer ${key.key}` };
    const baseline = t.eventBus.subscriberCount();
    const res = await openStream(keyHeaders);
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.eventBus.subscriberCount()).toBe(baseline + 1);
    const del = await t.app.request(`/v1/users/${owner.id}/api-keys/${key.id}`, {
      method: "DELETE",
      headers: owner.headers,
    });
    expect(del.status).toBe(204);
    const [gone] = await t.db
      .select({ id: apikeyTable.id })
      .from(apikeyTable)
      .where(eq(apikeyTable.id, key.id));
    expect(gone).toBeUndefined();
    const started = Date.now();
    await expectClosedWithin(res, started);
    expect(t.eventBus.subscriberCount()).toBe(baseline);
    expect((await me(keyHeaders)).status).toBe(401);
    expect((await t.app.request("/v1/events/stream", { headers: keyHeaders })).status).toBe(401);
  });

  it("closes the stream within one heartbeat after the user is disabled", async () => {
    const owner = await user("sse.disabled");
    const baseline = t.eventBus.subscriberCount();
    const res = await openStream(owner.headers);
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.eventBus.subscriberCount()).toBe(baseline + 1);
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, owner.id));
    const started = Date.now();
    await expectClosedWithin(res, started);
    expect(t.eventBus.subscriberCount()).toBe(baseline);
    expect((await me(owner.headers)).status).toBe(401);
    expect((await t.app.request("/v1/events/stream", { headers: owner.headers })).status).toBe(401);
  });
});

// Long enough for two heartbeats, so a re-check has certainly run.
const OPEN_FOR_MS = HEARTBEAT_MS * 2 + 100;

describe("SSE streams end when the principal loses a scope", () => {
  type Roles = Parameters<typeof createUser>[1]["roles"];

  async function account(username: string, roles: Roles, extraScopes: Scope[] = [], asked?: Scope[]) {
    const row = await createUser(t, { username, password: PASSWORD, roles, extraScopes });
    const signed = await signInAs(t, username, PASSWORD, asked);
    return { id: row.id, headers: signed.headers };
  }

  const change = (id: string, values: { roles?: string[]; extraScopes?: string[] }) =>
    t.db.update(userTable).set(values).where(eq(userTable.id, id));

  async function apiKey(owner: { id: string; headers: Record<string, string> }, scopes?: Scope[]) {
    const res = await t.app.request(`/v1/users/${owner.id}/api-keys`, {
      method: "POST",
      headers: { ...owner.headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "stream-key", ...(scopes ? { scopes } : {}) }),
    });
    expect(res.status).toBe(201);
    const key = (await res.json()) as { id: string; key: string };
    return { id: key.id, headers: { authorization: `Bearer ${key.key}` } };
  }

  async function expectEndsAfter(headers: Record<string, string>, act: () => Promise<unknown>) {
    const baseline = t.eventBus.subscriberCount();
    const res = await openStream(headers);
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.eventBus.subscriberCount()).toBe(baseline + 1);
    await act();
    await expectClosedWithin(res, Date.now());
    expect(t.eventBus.subscriberCount()).toBe(baseline);
  }

  async function expectStaysOpenAfter(headers: Record<string, string>, act: () => Promise<unknown>) {
    const baseline = t.eventBus.subscriberCount();
    const res = await openStream(headers);
    await new Promise((resolve) => setImmediate(resolve));
    await act();
    const body = await collectUntil(res, OPEN_FOR_MS);
    expect(body.ended).toBe(false);
    expect(body.text).toContain(": keepalive");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(t.eventBus.subscriberCount()).toBe(baseline);
  }

  it("closes a demoted user's stream within one heartbeat, though events:read remains", async () => {
    const user = await account("sse.demoted", ["owner"]);
    await expectEndsAfter(user.headers, () => change(user.id, { roles: ["dispatcher"] }));
    // The demoted user may open a new stream, filtered by what they hold now.
    const again = await openStream(user.headers);
    await again.body?.cancel();
  });

  it("closes the stream of a user left with no roles, who then gets 403", async () => {
    const user = await account("sse.stripped", ["dispatcher"]);
    await expectEndsAfter(user.headers, () => change(user.id, { roles: [] }));
    expect((await me(user.headers)).status).toBe(200);
    expect((await t.app.request("/v1/events/stream", { headers: user.headers })).status).toBe(403);
  });

  it("closes the stream when an extra scope it opened with is removed", async () => {
    const user = await account("sse.extra", ["dispatcher"], ["users:read"]);
    await expectEndsAfter(user.headers, () => change(user.id, { extraScopes: [] }));
  });

  it("closes a narrowed session's stream when the demotion reaches its scopes", async () => {
    const asked: Scope[] = ["events:read", "users:read"];
    const user = await account("sse.narrow", ["owner"], [], asked);
    await expectEndsAfter(user.headers, () => change(user.id, { roles: ["dispatcher"] }));
  });

  it("closes a narrowed session's stream when the session's own list shrinks", async () => {
    const user = await account("sse.shrunk", ["owner"], [], ["events:read", "users:read"]);
    await expectEndsAfter(user.headers, () =>
      t.db
        .update(sessionTable)
        .set({ scopes: ["events:read"] })
        .where(eq(sessionTable.userId, user.id)),
    );
  });

  it("closes an api key's stream when its owner is demoted", async () => {
    const owner = await account("sse.key.demoted", ["owner"]);
    const key = await apiKey(owner);
    await expectEndsAfter(key.headers, () => change(owner.id, { roles: ["dispatcher"] }));
  });

  it("closes an api key's stream when the key's metadata drops a scope", async () => {
    const owner = await account("sse.key.edited", ["owner"]);
    const key = await apiKey(owner, ["events:read", "users:read"]);
    await expectEndsAfter(key.headers, () =>
      t.db
        .update(apikeyTable)
        .set({ metadata: JSON.stringify({ scopes: ["events:read"] }) })
        .where(eq(apikeyTable.id, key.id)),
    );
  });

  it("closes an api key's stream when its metadata no longer parses", async () => {
    const owner = await account("sse.key.broken", ["owner"]);
    const key = await apiKey(owner);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expectEndsAfter(key.headers, () =>
        t.db.update(apikeyTable).set({ metadata: "{" }).where(eq(apikeyTable.id, key.id)),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps a stream open while every scope is still held, through a role change", async () => {
    const user = await account("sse.kept", ["dispatcher"]);
    await expectStaysOpenAfter(user.headers, () => change(user.id, { roles: ["dispatcher", "driver"] }));
  });

  it("keeps a narrowed session's stream open when a demotion misses its scopes", async () => {
    const user = await account("sse.kept.narrow", ["owner"], [], ["events:read", "stops:write:self"]);
    await expectStaysOpenAfter(user.headers, () => change(user.id, { roles: ["dispatcher"] }));
  });

  it("keeps an api key's stream open, narrowed or not, while nothing changes", async () => {
    const owner = await account("sse.kept.key", ["dispatcher"]);
    for (const scopes of [undefined, ["events:read"] as Scope[]]) {
      const key = await apiKey(owner, scopes);
      await expectStaysOpenAfter(key.headers, async () => {});
    }
  });
});

describe("SSE replay close-and-resume", () => {
  it("delivers 101–701 with no gap and no duplicates across a Last-Event-ID reconnect", async () => {
    const owner = await user("sse.replay");
    const baseline = t.eventBus.subscriberCount();
    const actor = { kind: "system" as const };
    const anchor = await writeEvent(t.db, {
      type: "replay.anchor",
      entityKind: "replaygap",
      entityId: "100",
      actor,
    });
    const inserted = await t.db
      .insert(events)
      .values(
        Array.from({ length: BACKLOG }, (_, i) => ({
          type: "replay.row",
          entityKind: "replaygap",
          entityId: String(i + 1),
          actorKind: "system",
          payload: {},
        })),
      )
      .returning({ id: events.id });
    const backlogIds = inserted.map((row) => row.id).sort((a, b) => a - b);
    expect(backlogIds).toHaveLength(BACKLOG);
    const pageEnd = backlogIds[REPLAY_PAGE - 1];
    if (pageEnd === undefined) throw new Error("replay page is empty");

    const res = await t.app.request("/v1/events/stream?entityKind=replaygap", {
      headers: { ...owner.headers, "last-event-id": String(anchor.id) },
    });
    expect(res.status).toBe(200);
    if (!res.body) throw new Error("no response body");
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const firstIds: number[] = [];
    let extraId = 0;
    let hooked = false;
    let ended = false;
    const deadline = Date.now() + 20_000;
    try {
      while (Date.now() < deadline) {
        const remaining = deadline - Date.now();
        const read = reader.read().then((chunk) => ({ ...chunk, timeout: false as const }));
        let timer: ReturnType<typeof setTimeout> | undefined;
        const chunk = await Promise.race([
          read,
          new Promise<{ done: false; value: undefined; timeout: true }>((resolve) => {
            timer = setTimeout(() => resolve({ done: false, value: undefined, timeout: true }), remaining);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (chunk.timeout) break;
        if (chunk.value) {
          buf += dec.decode(chunk.value, { stream: true });
          const parsed = pullFrames(buf);
          buf = parsed.rest;
          firstIds.push(...parsed.ids);
        }
        if (!hooked && firstIds.length > 0) {
          hooked = true;
          // Row 701, inserted while the first page is still going out.
          const extra = await writeEvent(t.db, {
            type: "replay.row",
            entityKind: "replaygap",
            entityId: "701",
            actor,
          });
          extraId = extra.id;
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (chunk.done) {
          ended = true;
          break;
        }
        if (pageEnd !== undefined && firstIds.some((id) => id > pageEnd)) break;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    expect(extraId).toBeGreaterThan(0);
    expect(firstIds.length).toBeGreaterThan(0);
    const resumeAt = Math.max(...firstIds);
    const second = await t.app.request("/v1/events/stream?entityKind=replaygap", {
      headers: { ...owner.headers, "last-event-id": String(resumeAt) },
    });
    expect(second.status).toBe(200);
    if (!second.body) throw new Error("no reconnect body");
    const reader2 = second.body.getReader();
    const secondIds: number[] = [];
    const want = new Set([...backlogIds, extraId]);
    const got = new Set(firstIds);
    buf = "";
    const secondDeadline = Date.now() + 15_000;
    try {
      while (got.size < want.size && Date.now() < secondDeadline) {
        const remaining = secondDeadline - Date.now();
        const read = reader2.read().then((chunk) => ({ ...chunk, timeout: false as const }));
        let timer: ReturnType<typeof setTimeout> | undefined;
        const chunk = await Promise.race([
          read,
          new Promise<{ done: false; value: undefined; timeout: true }>((resolve) => {
            timer = setTimeout(
              () => resolve({ done: false, value: undefined, timeout: true }),
              Math.max(remaining, 0),
            );
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (chunk.timeout || chunk.done) break;
        if (!chunk.value) continue;
        buf += dec.decode(chunk.value, { stream: true });
        const parsed = pullFrames(buf);
        buf = parsed.rest;
        for (const id of parsed.ids) {
          secondIds.push(id);
          got.add(id);
        }
      }
    } finally {
      await reader2.cancel().catch(() => {});
    }

    const delivered = [...firstIds, ...secondIds];
    const deliveredSet = [...got].sort((a, b) => a - b);
    const expected = [...want].sort((a, b) => a - b);
    expect(delivered).toHaveLength(new Set(delivered).size);
    expect(deliveredSet).toEqual(expected);
    expect(ended).toBe(true);
    expect(firstIds.some((id) => id > pageEnd)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(t.eventBus.subscriberCount()).toBe(baseline);
  });
});

describe("HEAD Last-Event-ID", () => {
  it("rejects a bad Last-Event-ID on HEAD the same way GET does", async () => {
    const owner = await user("sse.head");
    const baseline = t.eventBus.subscriberCount();
    for (const cursor of ["nope", "1e300", "-1", "1.5"]) {
      const head = await t.app.request("/v1/events/stream", {
        method: "HEAD",
        headers: { ...owner.headers, "last-event-id": cursor },
      });
      expect(head.status, cursor).toBe(400);
      expect(await head.text()).toBe("");
      const get = await t.app.request("/v1/events/stream", {
        headers: { ...owner.headers, "last-event-id": cursor },
      });
      expect(get.status, `GET ${cursor}`).toBe(400);
      await get.body?.cancel();
    }
    expect(t.eventBus.subscriberCount()).toBe(baseline);
    const ok = await t.app.request("/v1/events/stream", { method: "HEAD", headers: owner.headers });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("text/event-stream");
    expect(t.eventBus.subscriberCount()).toBe(baseline);
  });
});

const REPLAY_ROWS = 20;

async function seedReplay(entityId: string) {
  const anchor = await writeEvent(t.db, {
    type: "replay.anchor",
    entityKind: "replaylive",
    entityId,
    actor: { kind: "system" },
  });
  await t.db.insert(events).values(
    Array.from({ length: REPLAY_ROWS }, () => ({
      type: "replay.row",
      entityKind: "replaylive",
      entityId,
      actorKind: "system",
      payload: {},
    })),
  );
  return anchor.id;
}

// Replay blocks on the first unread frame, so the heartbeat can run. The
// subscriber drops when the re-check fails. Reading after that must end the
// body and must not deliver the rest of the page.
async function expectRevokeDuringReplay(
  headers: Record<string, string>,
  entityId: string,
  revoke: () => Promise<void>,
) {
  const anchorId = await seedReplay(entityId);
  const baseline = t.eventBus.subscriberCount();
  const res = await openStream(
    headers,
    String(anchorId),
    `entityKind=replaylive&entityId=${encodeURIComponent(entityId)}`,
  );
  const armedUntil = Date.now() + HEARTBEAT_MS;
  while (t.eventBus.subscriberCount() < baseline + 1 && Date.now() < armedUntil) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(t.eventBus.subscriberCount()).toBe(baseline + 1);
  await new Promise((resolve) => setImmediate(resolve));
  await revoke();
  const started = Date.now();
  while (t.eventBus.subscriberCount() > baseline && Date.now() - started <= CLOSE_BUDGET_MS) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(t.eventBus.subscriberCount()).toBe(baseline);
  expect(Date.now() - started).toBeLessThanOrEqual(CLOSE_BUDGET_MS);
  const body = await collectUntil(res, HEARTBEAT_MS);
  expect(body.ended).toBe(true);
  expect(body.text).not.toContain("event: error");
  expect(body.ids.length).toBeLessThan(REPLAY_ROWS);
}

describe("SSE replay stops when the principal is revoked", () => {
  it("ends within one heartbeat when the user is demoted during replay, before the full page is sent", async () => {
    const owner = await user("sse.replay.demoted");
    await expectRevokeDuringReplay(owner.headers, "sse.replay.demoted", async () => {
      await t.db
        .update(userTable)
        .set({ roles: ["dispatcher"] })
        .where(eq(userTable.id, owner.id));
    });
  });

  it("ends within one heartbeat when the session is revoked during replay, with no error frame, before the full page is sent", async () => {
    const owner = await user("sse.replay.session");
    await expectRevokeDuringReplay(owner.headers, "sse.replay.session", async () => {
      await t.db.delete(sessionTable).where(eq(sessionTable.token, owner.token));
    });
  });

  it("ends within one heartbeat when the device is revoked during replay, with no error frame, before the full page is sent", async () => {
    const owner = await user("sse.replay.device");
    const enrol = await t.app.request("/v1/auth/device-sessions", {
      method: "POST",
      headers: { ...owner.headers, "content-type": "application/json" },
      body: JSON.stringify({ deviceName: "tablet", platform: "ios", pin: "4821" }),
    });
    expect(enrol.status).toBe(201);
    const device = (await enrol.json()) as { deviceSessionId: string; deviceSecret: string };
    const unlock = await t.app.request("/v1/auth/unlock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceSessionId: device.deviceSessionId,
        deviceSecret: device.deviceSecret,
        pin: "4821",
      }),
    });
    expect(unlock.status).toBe(200);
    const token = ((await unlock.json()) as { token: string }).token;
    await expectRevokeDuringReplay({ authorization: `Bearer ${token}` }, "sse.replay.device", async () => {
      await t.db
        .update(deviceSessions)
        .set({ revokedAt: new Date() })
        .where(eq(deviceSessions.id, device.deviceSessionId));
      const [sessionRow] = await t.db
        .select({ id: sessionTable.id })
        .from(sessionTable)
        .where(eq(sessionTable.token, token));
      expect(sessionRow).toBeDefined();
    });
  });

  it("ends within one heartbeat when the api key is deleted during replay, with no error frame, before the full page is sent", async () => {
    const owner = await user("sse.replay.apikey");
    const created = await t.app.request(`/v1/users/${owner.id}/api-keys`, {
      method: "POST",
      headers: { ...owner.headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "replay-key" }),
    });
    expect(created.status).toBe(201);
    const key = (await created.json()) as { id: string; key: string };
    await expectRevokeDuringReplay({ authorization: `Bearer ${key.key}` }, "sse.replay.apikey", async () => {
      const del = await t.app.request(`/v1/users/${owner.id}/api-keys/${key.id}`, {
        method: "DELETE",
        headers: owner.headers,
      });
      expect(del.status).toBe(204);
    });
  });

  it("ends within one heartbeat when the user is disabled during replay, with no error frame, before the full page is sent", async () => {
    const owner = await user("sse.replay.disabled");
    await expectRevokeDuringReplay(owner.headers, "sse.replay.disabled", async () => {
      await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, owner.id));
    });
  });
});

describe("SSE replay skips hidden pages", () => {
  it("delivers 601+ after a full page of hidden rows 101–600 without reconnecting", async () => {
    const owner = await user("sse.hidden");
    const anchor = await writeEvent(t.db, {
      type: "replay.anchor",
      entityKind: "replayhidden",
      entityId: "100",
      actor: { kind: "system" },
    });
    await t.db.insert(events).values(
      Array.from({ length: REPLAY_PAGE }, (_, i) => ({
        type: "replay.row",
        entityKind: "replayhidden",
        entityId: String(101 + i),
        actorKind: "system",
        payload: {},
      })),
    );
    const visible = await t.db
      .insert(events)
      .values(
        [601, 602, 603].map((n) => ({
          type: "replay.row",
          entityKind: "replayhidden",
          entityId: String(n),
          actorKind: "system",
          payload: {},
        })),
      )
      .returning({ id: events.id });
    const visibleIds = visible.map((row) => row.id).sort((a, b) => a - b);
    const res = await openStream(owner.headers, String(anchor.id), "entityKind=replayhidden");
    const first = await collectUntil(res, 15_000, (ids) => ids.length >= visibleIds.length);
    expect(first.ids).toEqual(visibleIds);
    expect(first.text).not.toContain("event: error");
    expect(first.text).not.toMatch(/id: \d+\n\n/);
  });
});

describe("SSE live buffer cap", () => {
  it("closes and resumes when the live buffer overflows, with no gap", async () => {
    const owner = await user("sse.buffer");
    const entityId = "buffer-cap";
    const anchor = await writeEvent(t.db, {
      type: "replay.anchor",
      entityKind: "replaylive",
      entityId,
      actor: { kind: "system" },
    });
    const replayCount = 5;
    const replay = await t.db
      .insert(events)
      .values(
        Array.from({ length: replayCount }, () => ({
          type: "replay.row",
          entityKind: "replaylive",
          entityId,
          actorKind: "system",
          payload: {},
        })),
      )
      .returning({ id: events.id });
    const replayIds = replay.map((row) => row.id).sort((a, b) => a - b);
    const query = `entityKind=replaylive&entityId=${encodeURIComponent(entityId)}`;
    const res = await openStream(owner.headers, String(anchor.id), query);
    if (!res.body) throw new Error("no response body");
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const firstIds: number[] = [];
    const firstDeadline = Date.now() + 10_000;
    while (firstIds.length < 1 && Date.now() < firstDeadline) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (!chunk.value) continue;
      buf += dec.decode(chunk.value, { stream: true });
      const parsed = pullFrames(buf);
      buf = parsed.rest;
      firstIds.push(...parsed.ids);
    }
    expect(firstIds).toHaveLength(1);

    const extraCount = LIVE_BUFFER_CAP + 1;
    let seen = 0;
    const mark = t.eventBus.subscribe((e) => {
      if (e.entityKind === "replaylive" && e.entityId === entityId && e.id > (replayIds.at(-1) ?? 0))
        seen += 1;
    });
    const extra = await t.db
      .insert(events)
      .values(
        Array.from({ length: extraCount }, () => ({
          type: "replay.row",
          entityKind: "replaylive",
          entityId,
          actorKind: "system",
          payload: {},
        })),
      )
      .returning({ id: events.id });
    const extraIds = extra.map((row) => row.id).sort((a, b) => a - b);
    const seenDeadline = Date.now() + 15_000;
    while (seen < extraIds.length && Date.now() < seenDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    mark();
    expect(seen).toBe(extraIds.length);

    let ended = false;
    let text = "";
    const endDeadline = Date.now() + 10_000;
    while (Date.now() < endDeadline) {
      const chunk = await reader.read();
      if (chunk.value) {
        const piece = dec.decode(chunk.value, { stream: true });
        text += piece;
        buf += piece;
        const parsed = pullFrames(buf);
        buf = parsed.rest;
        firstIds.push(...parsed.ids);
      }
      if (chunk.done) {
        ended = true;
        break;
      }
    }
    await reader.cancel().catch(() => {});
    expect(ended).toBe(true);
    expect(text).not.toContain("event: error");
    expect(firstIds.filter((id) => extraIds.includes(id))).toEqual([]);
    expect([...firstIds].sort((a, b) => a - b)).toEqual(replayIds);

    const want = [...replayIds, ...extraIds];
    const got = new Set(firstIds);
    let resumeAt = Math.max(...firstIds);
    let resumes = 0;
    while (got.size < want.length && resumes < 4) {
      resumes += 1;
      const next = await openStream(owner.headers, String(resumeAt), query);
      const page = await collectUntil(next, 15_000, (ids) => got.size + ids.length >= want.length);
      expect(page.text).not.toContain("event: error");
      for (const id of page.ids) got.add(id);
      if (page.ids.length > 0) resumeAt = Math.max(resumeAt, ...page.ids);
    }
    expect([...got].sort((a, b) => a - b)).toEqual(want);
    expect(resumes).toBeGreaterThan(0);
  });
});
