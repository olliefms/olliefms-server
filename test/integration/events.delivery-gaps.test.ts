import { and, eq, gt } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/client.js";
import { events } from "../../src/db/schema/index.js";
import { createEventBus } from "../../src/events/bus.js";
import { writeEvent } from "../../src/events/journal.js";
import { registerEventVisibility } from "../../src/events/policy.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

let t: TestApp;
let h: Record<string, string>;
beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "olivia.owner", password: "correct horse battery", roles: ["owner"] });
  h = (await accessTokenFor(t, "olivia.owner")).headers;
  registerEventVisibility("gap", (p) => p.kind === "token");
});
afterAll(async () => {
  await t.stop();
});

const system = { kind: "system" } as const;
const gapEvent = (entityId: string) => ({ type: "gap.made", entityKind: "gap", entityId, actor: system });

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return check();
}

async function gapIds(): Promise<number[]> {
  const rows = await t.db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.entityKind, "gap"), gt(events.id, 0)));
  return rows.map((r) => r.id);
}

describe("event ids are a resumable cursor", () => {
  it("never commits an id below one a reader has already seen", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    let wrote!: () => void;
    const firstWrote = new Promise<void>((r) => {
      wrote = r;
    });
    const first = t.db.transaction(async (tx) => {
      const row = await writeEvent(tx, gapEvent("slow"));
      wrote();
      await hold;
      return row;
    });
    await firstWrote;
    let secondDone = false;
    const second = t.db
      .transaction((tx) => writeEvent(tx, gapEvent("fast")))
      .finally(() => {
        secondDone = true;
      });
    // Either the second writer commits now, or it waits on a lock until the first finishes.
    await waitFor(async () => {
      if (secondDone) return true;
      const waiting = await t.pool.query("select 1 from pg_locks where not granted limit 1");
      return (waiting.rowCount ?? 0) > 0;
    }, 5000);
    // A reader polling now sees these rows and keeps the highest id as its cursor.
    const visibleThen = new Set(await gapIds());
    const cursor = Math.max(0, ...visibleThen);
    release();
    const [a, b] = await Promise.all([first, second]);
    // A row the reader could not see must sort after its cursor, or `id > cursor` never returns it.
    const skipped = (await gapIds()).filter((id) => id <= cursor && !visibleThen.has(id));
    expect(skipped).toEqual([]);
    expect(a.id).toBeLessThan(b.id);
  });
});

// A second bus on the same LISTEN channel whose row loads go through `before`,
// called with each load's index. It can delay a load or make it fail; the row
// itself comes from the real table. (Superusers bypass row-level security, so a
// policy cannot slow the real bus's query.)
async function busWithLoads(before: (call: number) => Promise<void>) {
  let calls = 0;
  const db = {
    query: {
      events: {
        findFirst: async (args: Parameters<typeof t.db.query.events.findFirst>[0]) => {
          await before(calls++);
          return t.db.query.events.findFirst(args);
        },
      },
    },
  } as unknown as Db;
  const bus = await createEventBus(db, t.pool);
  const seen: (number | "gap")[] = [];
  bus.subscribe(
    (e) => {
      if (e.entityKind === "gap") seen.push(e.id);
    },
    () => seen.push("gap"),
  );
  return { seen, stop: () => bus.stop() };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the bus hands out events in id order", () => {
  it("does not deliver a later event while an earlier one is still loading", async () => {
    const bus = await busWithLoads(async (call) => {
      if (call === 0) await sleep(500);
    });
    try {
      const slow = await t.db.transaction((tx) => writeEvent(tx, gapEvent("slow-load")));
      const quick = await t.db.transaction((tx) => writeEvent(tx, gapEvent("after-slow")));
      expect(await waitFor(async () => bus.seen.length >= 2, 5000)).toBe(true);
      // A stream that wrote `quick` first would resume after it and never send `slow`.
      expect(bus.seen).toEqual([slow.id, quick.id]);
    } finally {
      await bus.stop();
    }
  });

  it("reports a failed load before delivering anything after it", async () => {
    const bus = await busWithLoads(async (call) => {
      if (call === 0) {
        await sleep(300);
        throw new Error("injected load failure");
      }
    });
    try {
      const bad = await t.db.transaction((tx) => writeEvent(tx, gapEvent("bad-load")));
      const next = await t.db.transaction((tx) => writeEvent(tx, gapEvent("after-bad")));
      expect(await waitFor(async () => bus.seen.includes(next.id), 5000)).toBe(true);
      // The gap ends streams with their cursor still below `bad`, so a resume replays it.
      expect(bus.seen).toEqual(["gap", next.id]);
      expect(bus.seen).not.toContain(bad.id);
    } finally {
      await bus.stop();
    }
  });
});

describe("live streams across a listener reconnect", () => {
  it("ends an open stream once the listener is back, so the client replays what it missed", async () => {
    const baseline = await t.db.transaction((tx) => writeEvent(tx, gapEvent("baseline")));
    const res = await t.app.request("/v1/events/stream?entityKind=gap", {
      headers: { ...h, "last-event-id": String(baseline.id) },
    });
    expect(res.status).toBe(200);
    if (!res.body) throw new Error("no body");
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let text = "";
    let ended = false;
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          ended = true;
          return;
        }
        text += dec.decode(value, { stream: true });
      }
    })();
    try {
      const listening = await t.pool.query<{ pid: number }>(
        "select pid from pg_stat_activity where query ilike 'LISTEN olliefms_events%' and pid <> pg_backend_pid()",
      );
      const pid = listening.rows[0]?.pid;
      expect(pid).toBeDefined();
      await t.pool.query("select pg_terminate_backend($1)", [pid]);
      // Written while nothing is listening, so its NOTIFY reaches no one.
      const missed = await t.db.transaction((tx) => writeEvent(tx, gapEvent("missed")));
      const resolved = await waitFor(async () => ended || text.includes(`id: ${missed.id}\n`), 8000);
      expect(resolved).toBe(true);
      const resumed = await t.app.request("/v1/events/stream?entityKind=gap", {
        headers: { ...h, "last-event-id": String(baseline.id) },
      });
      if (!resumed.body) throw new Error("no body");
      const r2 = resumed.body.getReader();
      let replay = "";
      const deadline = Date.now() + 5000;
      while (!replay.includes(`id: ${missed.id}\n`) && Date.now() < deadline) {
        const { value, done } = await r2.read();
        if (done) break;
        replay += dec.decode(value, { stream: true });
      }
      await r2.cancel();
      expect(replay).toContain(`id: ${missed.id}\n`);
    } finally {
      await reader.cancel().catch(() => {});
      await pump.catch(() => {});
    }
  });
});
