import { OpenAPIHono } from "@hono/zod-openapi";
import { getTableName } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../src/app.js";
import type { Principal, PrincipalEnv } from "../../src/core/auth/principal.js";
import type { EventRow } from "../../src/events/journal.js";
import { registerEventVisibility } from "../../src/events/policy.js";
import { mountEventRoutes } from "../../src/events/stream.js";
import { problemHandler } from "../../src/http/problems.js";

// One replay page. Same cap as LIVE_BUFFER_LIMIT in src/events/stream.ts.
const PAGE = 500;
// Long enough that the heartbeat is not what ends these streams.
const HEARTBEAT_MS = 60_000;

type Bus = {
  subscribe(fn: (e: EventRow) => void): () => void;
  emit(e: EventRow): void;
  subscriberCount(): number;
};

function bus(): Bus {
  const subs = new Set<(e: EventRow) => void>();
  return {
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    emit(e) {
      for (const fn of subs) fn(e);
    },
    subscriberCount: () => subs.size,
  };
}

function row(id: number, entityKind: string, entityId = String(id)): EventRow {
  return {
    id,
    occurredAt: new Date("2026-01-01T00:00:00.000Z"),
    type: "replay.row",
    entityKind,
    entityId,
    secondaryKind: null,
    secondaryId: null,
    actorKind: "system",
    actorId: null,
    onBehalfOfUserId: null,
    clientId: null,
    severity: "info",
    payload: {},
  };
}

function cursorOf(cond: unknown): number {
  const seen = new Set<unknown>();
  const walk = (value: unknown): number | undefined => {
    if (!value || typeof value !== "object" || seen.has(value)) return undefined;
    seen.add(value);
    if (value.constructor?.name === "Param" && typeof (value as { value?: unknown }).value === "number") {
      return (value as { value: number }).value;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = walk(item);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    for (const item of Object.values(value)) {
      const found = walk(item);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const cursor = walk(cond);
  if (cursor === undefined) throw new Error("replay query had no numeric cursor");
  return cursor;
}

type QueryState = {
  rows: EventRow[];
  live: boolean;
  eventQueries: number;
  sessionQueries: number;
  // The first events query returns nothing and runs `onEmpty` while the
  // subscriber is already attached. That is an empty replay snapshot.
  emptyOnce: boolean;
  onEmpty?: () => void;
  onEventQuery?: (n: number) => void;
};

// An access token that outlives every test here: the heartbeat's re-check of
// its principal row is what can end the stream.
const SESSION: Principal = {
  kind: "token",
  principalId: "principal-1",
  label: "user",
  issuer: "builtin",
  subject: "user-1",
  clientId: "client-1",
  displayName: "user-1",
  scopes: ["events:read"],
  expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
};

function mount(state: QueryState, eventBus: Bus, principal: Principal = SESSION) {
  const db = {
    select() {
      let table = "";
      let where: unknown;
      const builder = {
        from(t: unknown) {
          table = getTableName(t as never);
          return builder;
        },
        innerJoin() {
          return builder;
        },
        leftJoin() {
          return builder;
        },
        where(cond: unknown) {
          where = cond;
          return builder;
        },
        orderBy() {
          return builder;
        },
        // A no-cursor stream's starting id: the highest id there is, awaited
        // with no limit().
        // biome-ignore lint/suspicious/noThenProperty: stands in for drizzle's awaitable query
        then(resolve: (rows: { top: number }[]) => unknown, reject: (err: unknown) => unknown) {
          if (table !== "events")
            return Promise.reject(new Error(`unexpected head table ${table}`)).catch(reject);
          return Promise.resolve([{ top: Math.max(0, ...state.rows.map((r) => r.id)) }]).then(
            resolve,
            reject,
          );
        },
        // Both replay and the principal check await the limit() call.
        limit() {
          if (table === "principal") {
            state.sessionQueries += 1;
            // The principal row the token's re-check reads: present while live.
            return Promise.resolve(state.live ? [{ id: "principal-1" }] : []);
          }
          if (table !== "events") return Promise.reject(new Error(`unexpected query table ${table}`));
          state.eventQueries += 1;
          state.onEventQuery?.(state.eventQueries);
          if (state.emptyOnce) {
            state.emptyOnce = false;
            state.onEmpty?.();
            return Promise.resolve([]);
          }
          const cursor = cursorOf(where);
          const rows = state.rows
            .filter((r) => r.id > cursor)
            .sort((a, b) => a.id - b.id)
            .slice(0, PAGE)
            // The joined names, as a left join gives them for a system event.
            .map((r) => ({ ...r, personName: null, truckUnit: null }));
          return Promise.resolve(rows);
        },
      };
      return builder;
    },
  };
  const app = new OpenAPIHono<PrincipalEnv>();
  app.onError(problemHandler);
  app.use("*", async (c, next) => {
    c.set("principal", principal);
    await next();
  });
  mountEventRoutes(app, { db, eventBus, sseHeartbeatMs: HEARTBEAT_MS } as unknown as AppDeps);
  return app;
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

async function readBody(res: Response, deadlineMs: number, stop?: (ids: number[]) => boolean) {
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

function idsAboveGap(sent: number[], universe: number[]): number[] {
  const have = new Set(sent);
  const missing = universe.find((id) => !have.has(id));
  if (missing === undefined) return [];
  return sent.filter((id) => id > missing);
}

describe("SSE replay buffer overflow", () => {
  it("ends an empty replay page when ids 101–601 overflow the buffer, and a resume has no gap", async () => {
    const kind = "gapoverflow";
    registerEventVisibility(kind, () => true);
    const burst = Array.from({ length: PAGE + 1 }, (_, i) => row(101 + i, kind));
    const later = row(702, kind);
    const want = [...burst.map((r) => r.id), later.id];
    const events = bus();
    const state: QueryState = {
      rows: [...burst, later],
      live: true,
      eventQueries: 0,
      sessionQueries: 0,
      emptyOnce: true,
      // 702 is committed after the empty snapshot. On the overflowed buffer it
      // must not be written; the resume reads it back from the table.
      onEmpty: () => {
        for (const e of burst) events.emit(e);
        setImmediate(() => events.emit(later));
      },
    };
    const app = mount(state, events);
    const firstRes = await app.request("/v1/events/stream?entityKind=gapoverflow", {
      headers: { "last-event-id": "100" },
    });
    expect(firstRes.status).toBe(200);
    const first = await readBody(firstRes, 5_000);
    expect({
      ended: first.ended,
      has601: first.ids.includes(601),
      has702: first.ids.includes(702),
      aboveGap: idsAboveGap(first.ids, want),
      errorFrame: first.text.includes("event: error"),
    }).toEqual({ ended: true, has601: false, has702: false, aboveGap: [], errorFrame: false });
    expect(events.subscriberCount()).toBe(0);

    const got = [...first.ids];
    let cursor = got.length > 0 ? Math.max(...got) : 100;
    let resumes = 0;
    while (got.length < want.length && resumes < 4) {
      resumes += 1;
      const next = await app.request("/v1/events/stream?entityKind=gapoverflow", {
        headers: { "last-event-id": String(cursor) },
      });
      expect(next.status).toBe(200);
      const page = await readBody(next, 5_000, (ids) => got.length + ids.length >= want.length);
      expect(page.text).not.toContain("event: error");
      got.push(...page.ids);
      if (page.ids.length === 0) break;
      cursor = Math.max(cursor, ...page.ids);
    }
    expect(got).toEqual(want);
    expect(new Set(got).size).toBe(got.length);
    expect(resumes).toBeGreaterThan(0);
    expect(events.subscriberCount()).toBe(0);
  });
});

describe("SSE replay revoke between pages", () => {
  it("does not send the next replay page when the principal is revoked between pages", async () => {
    const kind = "pagerevoke";
    registerEventVisibility(kind, (_p, e) => Number(e.entityId) >= 601);
    const hidden = Array.from({ length: PAGE }, (_, i) => row(101 + i, kind));
    const visible = [row(601, kind), row(602, kind)];
    const events = bus();
    const state: QueryState = {
      rows: [...hidden, ...visible],
      live: true,
      eventQueries: 0,
      sessionQueries: 0,
      emptyOnce: false,
      // The revoke lands once the first page has been read, before the loop
      // asks for the next one. The heartbeat is 60s, so it is not the closer.
      onEventQuery: (n) => {
        if (n === 1) state.live = false;
      },
    };
    const app = mount(state, events);
    const res = await app.request("/v1/events/stream?entityKind=pagerevoke", {
      headers: { "last-event-id": "100" },
    });
    expect(res.status).toBe(200);
    const body = await readBody(res, 3_000);
    expect(body.ended).toBe(true);
    expect(body.text).not.toContain("event: error");
    expect(body.ids).toEqual([]);
    expect(state.eventQueries).toBe(1);
    expect(state.sessionQueries).toBeGreaterThan(0);
    expect(events.subscriberCount()).toBe(0);
  });
});

// More than one buffer cap of visible rows arrives while a hidden backlog is
// scanned. 200 per query overflows the 500 cap before four hidden pages end.
const VISIBLE_PER_QUERY = 200;
const VISIBLE_FROM = 5001;

describe("SSE replay hidden backlog under a visible load", () => {
  it("sends a new visible id on each reconnect when hidden pages overflow the buffer", async () => {
    const kind = "hidlivelock";
    registerEventVisibility(kind, (_p, e) => e.id >= VISIBLE_FROM);
    const hidden = Array.from({ length: 4 * PAGE }, (_, i) => row(101 + i, kind));
    const events = bus();
    let nextVisible = VISIBLE_FROM;
    const state: QueryState = {
      rows: [...hidden],
      live: true,
      eventQueries: 0,
      sessionQueries: 0,
      emptyOnce: false,
      // Each replay query commits the new rows and delivers them on the bus
      // while the subscriber is attached, same as an insert during the scan.
      onEventQuery: () => {
        for (let i = 0; i < VISIBLE_PER_QUERY; i++) {
          const e = row(nextVisible, kind);
          nextVisible += 1;
          state.rows.push(e);
          events.emit(e);
        }
      },
    };
    const app = mount(state, events);
    const got: number[] = [];
    let cursor = 100;
    for (let n = 1; n <= 5; n++) {
      const from = cursor;
      const res = await app.request("/v1/events/stream?entityKind=hidlivelock", {
        headers: { "last-event-id": String(from) },
      });
      expect(res.status).toBe(200);
      const page = await readBody(res, 1_000);
      expect(page.text).not.toContain("event: error");
      expect(page.ids.length, `reconnect ${n} from ${from}`).toBeGreaterThan(0);
      expect(page.ids.every((id) => id > from)).toBe(true);
      got.push(...page.ids);
      cursor = Math.max(from, ...page.ids);
      expect(events.subscriberCount()).toBe(0);
    }
    const visible = state.rows
      .filter((r) => r.id >= VISIBLE_FROM)
      .map((r) => r.id)
      .sort((a, b) => a - b);
    const holes: number[] = [];
    for (let i = 1; i < got.length; i++) {
      const prev = got[i - 1];
      const id = got[i];
      if (prev === undefined || id === undefined || id !== prev + 1) holes.push(id ?? -1);
    }
    expect(holes).toEqual([]);
    expect(new Set(got).size).toBe(got.length);
    expect(idsAboveGap(got, visible)).toEqual([]);
    expect(got[0]).toBe(VISIBLE_FROM);
    expect(events.subscriberCount()).toBe(0);
  });
});

describe("SSE live events at a token's exp", () => {
  it("writes no live event once exp has passed, even before the exp timer fires", async () => {
    const kind = "liveexp";
    registerEventVisibility(kind, () => true);
    const events = bus();
    const state: QueryState = {
      rows: [],
      live: true,
      eventQueries: 0,
      sessionQueries: 0,
      emptyOnce: false,
    };
    // Far enough off that neither timer fires during the test.
    const expiresAt = new Date(Date.now() + HEARTBEAT_MS);
    const app = mount(state, events, {
      kind: "token",
      principalId: "principal-1",
      label: "user",
      issuer: "https://id.example.com",
      subject: "user-1",
      clientId: "client-1",
      displayName: "user-1",
      scopes: ["events:read"],
      expiresAt,
    });
    const res = await app.request("/v1/events/stream");
    expect(res.status).toBe(200);
    events.emit(row(1, kind));
    // Only the clock moves, so the filter alone decides about this row.
    const clock = vi.spyOn(Date, "now").mockReturnValue(expiresAt.getTime());
    try {
      events.emit(row(2, kind));
    } finally {
      clock.mockRestore();
    }
    events.emit(row(3, kind));
    const body = await readBody(res, 3_000, (ids) => ids.includes(3));
    expect(body.ids).toEqual([1, 3]);
    expect(events.subscriberCount()).toBe(0);
  });
});
