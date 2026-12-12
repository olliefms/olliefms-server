import { max, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events } from "../../src/db/schema/index.js";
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

describe("event stream limits", () => {
  it("refuses a caller's stream past STREAMS_PER_PRINCIPAL, and gives the slot back when one ends", async () => {
    const a = await t.app.request("/v1/events/stream", { headers: ownerH });
    const b = await t.app.request("/v1/events/stream", { headers: ownerH });
    expect([a.status, b.status]).toEqual([200, 200]);
    const c = await t.app.request("/v1/events/stream", { headers: ownerH });
    expect(c.status).toBe(429);
    expect(await c.json()).toMatchObject({ type: expect.stringContaining("too-many-streams") });
    // HEAD opens no stream, so it is not counted or refused.
    const head = await t.app.request("/v1/events/stream", { method: "HEAD", headers: ownerH });
    expect(head.status).toBe(200);
    await a.body?.cancel();
    expect(
      await waitFor(async () => {
        const d = await t.app.request("/v1/events/stream", { headers: ownerH });
        if (d.status !== 200) return false;
        await d.body?.cancel();
        return true;
      }),
    ).toBe(true);
    await b.body?.cancel();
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
});
