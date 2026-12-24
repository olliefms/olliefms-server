import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { BUILTIN_ISSUER, findPrincipalBySubject, setStatus } from "../../src/core/auth/directory.js";
import type { IssuerVerifier } from "../../src/core/auth/issuer.js";
import { streamPrincipalLive, tokenPrincipalLive } from "../../src/core/auth/principal.js";
import type { Scope } from "../../src/core/auth/scopes.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { device as deviceTable, events, user as userTable } from "../../src/db/schema/index.js";
import { writeEvent } from "../../src/events/journal.js";
import { registerEventVisibility } from "../../src/events/policy.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { enrol, seedCredential, seedDevice, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// No tablet setting gives events:read. While this is on, devices hold it anyway,
// so the stream's device branch can be driven end to end.
const streaming = vi.hoisted(() => ({ on: false }));
vi.mock("../../src/core/auth/deviceScopes.js", async (original) => {
  const real = await original<typeof import("../../src/core/auth/deviceScopes.js")>();
  return {
    ...real,
    scopesOfTablet: (...given: Parameters<typeof real.scopesOfTablet>) => [
      ...real.scopesOfTablet(...given),
      ...(streaming.on ? ["events:read"] : []),
    ],
  };
});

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
  registerEventVisibility("replaygap", (p) => p.kind !== "anonymous");
  registerEventVisibility("replaylive", (p) => p.kind !== "anonymous");
  // Rows 101–600 are hidden. 601 and above are visible. Nothing is visible by
  // default; this registration is the test's rule only.
  registerEventVisibility("replayhidden", (_p, e) => Number(e.entityId) >= 601);
});

afterAll(async () => {
  await t.stop();
});

async function user(username: string) {
  const row = await createUser(t, { username, password: PASSWORD, roles: ["owner"] });
  const signed = await accessTokenFor(t, username);
  return { id: row.id, username, ...signed };
}

type StreamDevice = { id: string; headers: Record<string, string>; owner: Record<string, string> };
let devices = 0;

// A device that may open the events stream, which no tablet setting allows.
async function streamDevice(username: string): Promise<StreamDevice> {
  streaming.on = true;
  const owner = await user(username);
  const seeded = await seedDevice(t.db, { enrolledBy: owner.id });
  const { headers } = await unlock(t.app, seeded.id, seeded.secret);
  return { id: seeded.id, headers, owner: owner.headers };
}

function me(headers: Record<string, string>) {
  return t.app.request("/v1/me", { headers });
}

// Disables a built-in account as `user disable` does: the user and its principal.
async function userDisable(username: string) {
  expect((await cli(t, ["user", "disable", username])).code).toBe(0);
}

// The principal a built-in account's tokens resolve to.
async function principalOf(userId: string) {
  const row = await findPrincipalBySubject(t.db, BUILTIN_ISSUER, userId);
  if (!row) throw new Error("no principal");
  return row.id;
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
  it("closes the stream within one heartbeat after the principal is disabled", async () => {
    const owner = await user("sse.principal");
    const baseline = t.eventBus.subscriberCount();
    const res = await openStream(owner.headers);
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.eventBus.subscriberCount()).toBe(baseline + 1);
    await setStatus(t.db, await principalOf(owner.id), "disabled");
    const started = Date.now();
    await expectClosedWithin(res, started);
    expect(t.eventBus.subscriberCount()).toBe(baseline);
    expect((await me(owner.headers)).status).toBe(403);
    expect((await t.app.request("/v1/events/stream", { headers: owner.headers })).status).toBe(403);
  });

  it("re-checks a token as not live from its exp, with no leeway", async () => {
    const owner = await user("sse.token.recheck");
    const live = {
      kind: "token" as const,
      principalId: await principalOf(owner.id),
      label: "user" as const,
      issuer: BUILTIN_ISSUER,
      subject: owner.id,
      clientId: "client",
      displayName: owner.username,
      scopes: [SCOPE.eventsRead],
      expiresAt: new Date(Date.now() + 60_000),
    };
    expect(await streamPrincipalLive(t, live)).toBe(true);
    const at = live.expiresAt.getTime();
    expect(await tokenPrincipalLive(t.db, live, at - 1)).toBe(true);
    expect(await tokenPrincipalLive(t.db, live, at)).toBe(false);
    expect(await streamPrincipalLive(t, { ...live, expiresAt: new Date(Date.now() - 1) })).toBe(false);
  });

  it("ends a token's stream at its exp, with no leeway", async () => {
    const owner = await user("sse.token.expiry");
    const principalId = await principalOf(owner.id);
    const expiresAt = new Date(Date.now() + 2 * HEARTBEAT_MS + 150);
    // The same app over the same database, with a verifier that accepts one
    // bearer as the owner's token expiring soon.
    const verifier = {
      issuer: "http://localhost:3000/idp",
      verify: async (bearer: string) =>
        bearer === "short"
          ? {
              ok: true,
              token: {
                issuer: "http://localhost:3000/idp",
                subject: owner.id,
                clientId: "client",
                scopes: [SCOPE.eventsRead],
                expiresAt,
                profile: { email: null, emailVerified: null, preferredUsername: null, name: null },
              },
            }
          : { ok: false, error: "invalid_token", reason: "malformed token" },
    } as unknown as IssuerVerifier;
    const builtin = (await import("../../src/idp/index.js")).createBuiltinAccounts({
      db: t.db,
      config: t.config,
      ...(t.authServer ? { authServer: t.authServer } : {}),
    });
    const app = buildApp({
      db: t.db,
      builtin,
      config: t.config,
      version: "test",
      driverProfileIdFor: async () => null,
      eventBus: t.eventBus,
      notificationBus: t.notificationBus,
      sseHeartbeatMs: HEARTBEAT_MS,
      issuerVerifier: verifier,
    });
    const headers = { authorization: "Bearer short" };
    expect(((await (await app.request("/v1/me", { headers })).json()) as { id: string }).id).toBe(
      principalId,
    );
    const baseline = t.eventBus.subscriberCount();
    const res = await app.request("/v1/events/stream", { headers });
    expect(res.status).toBe(200);
    const body = await collectUntil(res, expiresAt.getTime() - Date.now() + CLOSE_BUDGET_MS);
    expect(body.ended).toBe(true);
    expect(Date.now()).toBeGreaterThanOrEqual(expiresAt.getTime());
    expect(Date.now()).toBeLessThanOrEqual(expiresAt.getTime() + CLOSE_BUDGET_MS);
    expect(t.eventBus.subscriberCount()).toBe(baseline);
    expect((await app.request("/v1/events/stream", { headers })).status).toBe(401);
  });

  it.each([
    [
      "the device is revoked, its credential row still there",
      async (d: StreamDevice) => {
        await t.db.update(deviceTable).set({ revokedAt: new Date() }).where(eq(deviceTable.id, d.id));
      },
    ],
    [
      "the device is revoked through the API",
      async (d: StreamDevice) => {
        const res = await t.app.request(`/v1/devices/${d.id}/revoke`, { method: "POST", headers: d.owner });
        expect(res.status).toBe(200);
      },
    ],
    [
      "its secret is rotated",
      async (d: StreamDevice) => {
        const res = await t.app.request(`/v1/devices/${d.id}/rotate-secret`, {
          method: "POST",
          headers: d.owner,
        });
        expect(res.status).toBe(200);
      },
    ],
    [
      "its principal is disabled, its credential row still there",
      async (d: StreamDevice) => {
        await setStatus(t.db, d.id, "disabled");
      },
    ],
    [
      "its principal is disabled through the API",
      async (d: StreamDevice) => {
        const res = await t.app.request(`/v1/principals/${d.id}/disable`, {
          method: "POST",
          headers: d.owner,
        });
        expect(res.status).toBe(200);
      },
    ],
  ])("closes a device's stream within one heartbeat after %s", async (_name, revoke) => {
    const d = await streamDevice(`sse.device.${++devices}`);
    const baseline = t.eventBus.subscriberCount();
    const res = await openStream(d.headers);
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.eventBus.subscriberCount()).toBe(baseline + 1);
    await revoke(d);
    const started = Date.now();
    await expectClosedWithin(res, started);
    expect(t.eventBus.subscriberCount()).toBe(baseline);
    expect((await me(d.headers)).status).toBe(401);
    expect((await t.app.request("/v1/events/stream", { headers: d.headers })).status).toBe(401);
  });

  it("ends a device's stream at its credential's expiry, with no leeway", async () => {
    const d = await streamDevice("sse.device.expiry");
    const expiresAt = new Date(Date.now() + 2 * HEARTBEAT_MS + 150);
    const short = await seedCredential(t.db, d.id, expiresAt);
    const baseline = t.eventBus.subscriberCount();
    const res = await openStream(short.headers);
    const body = await collectUntil(res, expiresAt.getTime() - Date.now() + CLOSE_BUDGET_MS);
    expect(body.ended).toBe(true);
    expect(Date.now()).toBeGreaterThanOrEqual(expiresAt.getTime());
    expect(Date.now()).toBeLessThanOrEqual(expiresAt.getTime() + CLOSE_BUDGET_MS);
    expect(t.eventBus.subscriberCount()).toBe(baseline);
    expect((await me(short.headers)).status).toBe(401);
    // The device's other credential is another credential.
    expect((await me(d.headers)).status).toBe(200);
  });

  it("ends a device's stream within one heartbeat of losing a scope it opened with", async () => {
    const d = await streamDevice("sse.device.narrowed");
    const res = await openStream(d.headers);
    streaming.on = false;
    await expectClosedWithin(res, Date.now());
    expect((await me(d.headers)).status).toBe(200);
  });

  it("refuses the truck bundle the events stream: it holds no events:read", async () => {
    streaming.on = false;
    const owner = await user("sse.device.bundle");
    const { device, secret } = await enrol(t, owner.headers);
    const { headers } = await unlock(t.app, device.id, secret);
    const res = await t.app.request("/v1/events/stream", { headers });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { requiredScope: string }).requiredScope).toBe("olliefms:events:read");
  });

  it("closes a narrowed token's stream within one heartbeat after `user disable`", async () => {
    const owner = await user("sse.disabled");
    const narrowed = await accessTokenFor(t, "sse.disabled", [SCOPE.eventsRead]);
    const baseline = t.eventBus.subscriberCount();
    const streams = [await openStream(owner.headers), await openStream(narrowed.headers)];
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.eventBus.subscriberCount()).toBe(baseline + 2);
    await userDisable("sse.disabled");
    const started = Date.now();
    for (const res of streams) await expectClosedWithin(res, started);
    expect(t.eventBus.subscriberCount()).toBe(baseline);
    for (const headers of [owner.headers, narrowed.headers]) {
      expect((await me(headers)).status).toBe(403);
      expect((await t.app.request("/v1/events/stream", { headers })).status).toBe(403);
    }
  });
});

// Long enough for two heartbeats, so a re-check has certainly run.
const OPEN_FOR_MS = HEARTBEAT_MS * 2 + 100;

// A token's scopes come from the token, which cannot change: a demotion reaches
// a stream when its token expires and the client gets a new one, at most one
// access-token lifetime later (the accepted gap, plan §2.1, §4.4). Disabling
// the account is the immediate cut-off.
describe("SSE streams and a change of scopes", () => {
  type Roles = Parameters<typeof createUser>[1]["roles"];

  async function account(username: string, roles: Roles, extraScopes: Scope[] = [], asked?: Scope[]) {
    const row = await createUser(t, { username, password: PASSWORD, roles, extraScopes });
    const signed = await accessTokenFor(t, username, asked);
    return { id: row.id, headers: signed.headers };
  }

  const change = (id: string, values: { roles?: string[]; extraScopes?: string[] }) =>
    t.db.update(userTable).set(values).where(eq(userTable.id, id));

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

  it("does not end on a role demotion before the token expires", async () => {
    const user = await account("sse.demoted", ["owner"]);
    await expectStaysOpenAfter(user.headers, () => change(user.id, { roles: ["dispatcher"] }));
    // A new token carries the demotion.
    const fresh = await accessTokenFor(t, "sse.demoted", [SCOPE.usersRead, SCOPE.eventsRead]);
    expect(((await (await me(fresh.headers)).json()) as { scopes: string[] }).scopes).toEqual([
      "olliefms:events:read",
    ]);
  });

  it("does not end when an extra scope it opened with is removed", async () => {
    const user = await account("sse.extra", ["dispatcher"], ["users:read"]);
    await expectStaysOpenAfter(user.headers, () => change(user.id, { extraScopes: [] }));
  });

  it("keeps a stream open while every scope is still held, through a role change", async () => {
    const user = await account("sse.kept", ["dispatcher"]);
    await expectStaysOpenAfter(user.headers, () => change(user.id, { roles: ["dispatcher", "driver"] }));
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
  it("ends within one heartbeat when the principal is disabled during replay, with no error frame, before the full page is sent", async () => {
    const owner = await user("sse.replay.principal");
    const principalId = await principalOf(owner.id);
    await expectRevokeDuringReplay(owner.headers, "sse.replay.principal", async () => {
      await setStatus(t.db, principalId, "disabled");
    });
  });

  it("ends within one heartbeat when the device is revoked during replay, with no error frame, before the full page is sent", async () => {
    const d = await streamDevice("sse.replay.device");
    await expectRevokeDuringReplay(d.headers, "sse.replay.device", async () => {
      // The credential row stays, so this is the device branch of the re-check.
      await t.db.update(deviceTable).set({ revokedAt: new Date() }).where(eq(deviceTable.id, d.id));
    });
  });

  it("ends within one heartbeat when the device's secret is rotated during replay, with no error frame, before the full page is sent", async () => {
    const d = await streamDevice("sse.replay.rotated");
    await expectRevokeDuringReplay(d.headers, "sse.replay.rotated", async () => {
      const res = await t.app.request(`/v1/devices/${d.id}/rotate-secret`, {
        method: "POST",
        headers: d.owner,
      });
      expect(res.status).toBe(200);
    });
  });

  it("ends within one heartbeat when the user is disabled during replay, with no error frame, before the full page is sent", async () => {
    const owner = await user("sse.replay.disabled");
    await expectRevokeDuringReplay(owner.headers, "sse.replay.disabled", () =>
      userDisable("sse.replay.disabled"),
    );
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
