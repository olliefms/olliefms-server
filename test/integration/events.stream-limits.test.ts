import { type AddressInfo, connect } from "node:net";
import { serve } from "@hono/node-server";
import { max, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events } from "../../src/db/schema/index.js";
import { registerEventVisibility } from "../../src/events/policy.js";
import { HIDDEN_PAGE_LIMIT, REPLAY_LIMIT } from "../../src/events/sse.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// The stream limits from #12: open streams per caller, and how much of a
// table a caller sees none of one request scans.

let t: TestApp;
let ownerH: Record<string, string>;
beforeAll(async () => {
  t = await testApp({ STREAMS_PER_PRINCIPAL: "2" });
  await createUser(t, { username: "olivia.owner", password: "correct horse battery", roles: ["owner"] });
  ownerH = (await accessTokenFor(t, "olivia.owner")).headers;
});
afterAll(async () => {
  await t.stop();
});

async function waitFor(check: () => Promise<boolean>, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return check();
}

// Everything the response sends until it ends, or until timeoutMs passes.
async function readToEnd(res: Response, timeoutMs = 10_000): Promise<{ text: string; ended: boolean }> {
  if (!res.body) throw new Error("no response body");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), Math.max(deadline - Date.now(), 0));
      });
      const got = await Promise.race([reader.read(), timeout]);
      if (timer) clearTimeout(timer);
      if (got === "timeout") return { text, ended: false };
      if (got.done) return { text, ended: true };
      text += dec.decode(got.value);
    }
    return { text, ended: false };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

describe("a server that stops", () => {
  it("ends every open stream as a finished answer, and one opened later at once", async () => {
    const stopping = new AbortController();
    const stops = await testApp({}, { stopping: stopping.signal });
    try {
      await createUser(stops, { username: "sam.stop", password: "correct horse battery", roles: ["owner"] });
      const { headers } = await accessTokenFor(stops, "sam.stop");
      const open = (path: string) => stops.app.request(path, { headers });
      const live = await Promise.all([open("/v1/events/stream"), open("/v1/notifications/stream")]);
      const read = live.map((res) => readToEnd(res));
      await new Promise((r) => setTimeout(r, 100));
      const started = Date.now();
      stopping.abort();
      for (const got of await Promise.all(read)) {
        expect(got.ended).toBe(true);
        // Where the client carries on from.
        expect(got.text).toContain("id: ");
      }
      expect((await readToEnd(await open("/v1/events/stream"))).ended).toBe(true);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      await stops.stop();
    }
  });
});

describe("event stream limits", () => {
  it("ends a caller's oldest stream for one past STREAMS_PER_PRINCIPAL, and no other", async () => {
    const open = async () => {
      const res = await t.app.request("/v1/events/stream", { headers: ownerH });
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      if (!reader) throw new Error("no response body");
      const stream = { ended: false, close: () => reader.cancel() };
      void (async () => {
        while (!(await reader.read()).done);
        stream.ended = true;
      })();
      return stream;
    };
    const settle = () => new Promise((r) => setTimeout(r, 100));
    const a = await open();
    const b = await open();
    // HEAD opens no stream, so it ends none.
    await t.app.request("/v1/events/stream", { method: "HEAD", headers: ownerH });
    await settle();
    expect([a.ended, b.ended]).toEqual([false, false]);
    // Nobody told the server that a's page is gone, as behind some proxies.
    const c = await open();
    expect(await waitFor(async () => a.ended)).toBe(true);
    await settle();
    expect([b.ended, c.ended]).toEqual([false, false]);
    // One that its client closes gives its place back, so the next ends none.
    await c.close();
    await settle();
    const d = await open();
    await settle();
    expect([b.ended, d.ended]).toEqual([false, false]);
    await b.close();
    await d.close();
  });

  it("closes the socket of an ended stream whose client has stopped reading", async () => {
    const [before] = await t.db.select({ top: max(events.id) }).from(events);
    await t.db.execute(sql`
      insert into events (type, entity_kind, entity_id, actor_kind, payload)
      select 'customer.updated', 'customer', gen_random_uuid()::text, 'system',
             jsonb_build_object('name', repeat('x', 40000)) from generate_series(1, 400)`);
    const server = serve({ fetch: t.app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise((r) => server.once("listening", r));
    const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
    try {
      socket.pause();
      socket.on("error", () => {});
      const headers = { ...ownerH, host: "localhost", "last-event-id": String(before?.top ?? 0) };
      const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`);
      socket.write(`GET /v1/events/stream HTTP/1.1\r\n${lines.join("")}\r\n`);
      await new Promise((r) => setTimeout(r, 1000));
      const open = () => new Promise<number>((r) => server.getConnections((_, n) => r(n)));
      expect(await open()).toBe(1);
      // Two more end it, by the limit.
      const more = await Promise.all(
        [1, 2].map(() => t.app.request("/v1/events/stream", { headers: ownerH })),
      );
      expect(await waitFor(async () => (await open()) === 0, 10_000)).toBe(true);
      for (const res of more) await res.body?.cancel();
    } finally {
      socket.destroy();
      server.close();
    }
  });

  it("ends a replay over rows the caller cannot see with an id-only frame past them", async () => {
    const [before] = await t.db.select({ top: max(events.id) }).from(events);
    const start = before?.top ?? 0;
    // A kind no policy registers: nobody sees it.
    const hidden = HIDDEN_PAGE_LIMIT * REPLAY_LIMIT + 1;
    await t.db.execute(sql`
      insert into events (type, entity_kind, entity_id, actor_kind)
      select 'secret.thing', 'secretkind', 's' || g, 'system' from generate_series(1, ${hidden}) g`);
    const res = await t.app.request("/v1/events/stream", {
      headers: { ...ownerH, "last-event-id": String(start) },
    });
    expect(res.status).toBe(200);
    const { text, ended } = await readToEnd(res);
    expect(ended).toBe(true);
    // Only the id-only frame: no event was dispatched.
    expect(text).not.toContain("event:");
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids).toEqual([start + HIDDEN_PAGE_LIMIT * REPLAY_LIMIT]);
  });

  it("ends a page the caller sees some of past its last row, seen or not", async () => {
    registerEventVisibility("halfseen", () => true);
    const [before] = await t.db.select({ top: max(events.id) }).from(events);
    const start = before?.top ?? 0;
    // Two pages: of the first only the third row is seen, of the second only the last.
    await t.db.execute(sql`
      insert into events (type, entity_kind, entity_id, actor_kind)
      select 'some.thing', case when g in (3, ${2 * REPLAY_LIMIT}) then 'halfseen' else 'secretkind' end, 's' || g, 'system'
      from generate_series(1, ${2 * REPLAY_LIMIT}) g order by g`);
    const replay = async (after: number) => {
      const res = await t.app.request("/v1/events/stream", {
        headers: { ...ownerH, "last-event-id": String(after) },
      });
      const { text, ended } = await readToEnd(res);
      expect(ended).toBe(true);
      return {
        ids: [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]) - start),
        seen: text.match(/^event:/gm)?.length,
      };
    };
    expect(await replay(start)).toEqual({ ids: [3, REPLAY_LIMIT], seen: 1 });
    expect(await replay(start + REPLAY_LIMIT)).toEqual({ ids: [2 * REPLAY_LIMIT], seen: 1 });
  });
});
