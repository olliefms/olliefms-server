import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  apikey as apikeyTable,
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
// The stream replays at most one page, then ends. 600 rows after the cursor
// is the #6 case (101–700) plus the row inserted during that replay.
const REPLAY_PAGE = 500;
const BACKLOG = 600;

let t: TestApp;

beforeAll(async () => {
  t = await testApp({}, { sseHeartbeatMs: HEARTBEAT_MS });
  registerEventVisibility("replaygap", (p) => p.kind !== "anonymous" && p.kind !== "device");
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

async function openStream(headers: Record<string, string>, lastEventId?: string) {
  const res = await t.app.request("/v1/events/stream", {
    headers: lastEventId === undefined ? headers : { ...headers, "last-event-id": lastEventId },
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  return res;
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
    const del = await t.app.request(`/v1/users/${owner.id}/credentials/${device.deviceSessionId}`, {
      method: "DELETE",
      headers: owner.headers,
    });
    expect(del.status).toBe(204);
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
    if (!ended && firstIds.some((id) => id > pageEnd)) {
      expect(ended).toBe(true);
    }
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
