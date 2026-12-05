import { OpenAPIHono } from "@hono/zod-openapi";
import { describe, expect, it } from "vitest";
import type { AppDeps } from "../../src/app.js";
import type { Principal, PrincipalEnv, SignedIn } from "../../src/core/auth/principal.js";
import { type StreamSource, serveStream } from "../../src/events/sse.js";

// A no-cursor stream's start frame (#19): every id the stream sends, with or
// without data, is higher than the one before, so Last-Event-ID never moves back.

type Row = { id: number; hidden?: boolean };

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

function bus() {
  const subs = new Set<(r: Row) => void>();
  return {
    subscribe(fn: (r: Row) => void) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    emit(r: Row) {
      for (const fn of subs) fn(r);
    },
  };
}

function mount(source: (p: SignedIn) => StreamSource<Row>) {
  const app = new OpenAPIHono<PrincipalEnv>();
  app.use("*", async (c, next) => {
    c.set("principal", SESSION);
    await next();
  });
  // The heartbeat never fires here, and a short replay page does not
  // re-check the principal, so the stream reads no table of its own.
  const deps = { db: {}, sseHeartbeatMs: 60_000 } as unknown as Pick<AppDeps, "db" | "sseHeartbeatMs">;
  app.get("/stream", (c) => serveStream(c, deps, source));
  return app;
}

// Every id the stream sent, in order: data frames and id-only frames alike.
const sentIds = (text: string) => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));

async function read(res: Response, until: (text: string) => boolean, budgetMs = 2_000) {
  if (!res.body) throw new Error("no body");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = "";
  const deadline = Date.now() + budgetMs;
  try {
    while (!until(text) && Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), deadline - Date.now());
        }),
      ]);
      clearTimeout(timer);
      if (chunk === "timeout" || chunk.done) break;
      text += dec.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text;
}

describe("a stream with no cursor", () => {
  it("writes buffered rows at or below its start before the start frame, and replays after it", async () => {
    const b = bus();
    // 100 is visible and arrived live before the start was read; 101 is the
    // highest id but hidden from this caller; 102 commits during the replay.
    const table: Row[] = [{ id: 100 }, { id: 101, hidden: true }, { id: 102 }];
    const app = mount(() => ({
      name: "test",
      bus: b,
      async head() {
        b.emit({ id: 100 });
        return 101;
      },
      async page(after) {
        b.emit({ id: 102 });
        return table.filter((r) => r.id > after);
      },
      visible: (r) => !r.hidden,
      frame: (r) => `id: ${r.id}\nevent: row\ndata: {}\n\n`,
    }));
    const res = await app.request("/stream");
    expect(res.status).toBe(200);
    const text = await read(res, (t) => sentIds(t).includes(102));
    expect(sentIds(text)).toEqual([100, 101, 102]);
    expect(text).toContain("id: 101\n\n");
    expect(text).not.toContain("id: 101\nevent:");
  });

  it("drops a live row at or below its start that arrives after the start frame", async () => {
    const b = bus();
    let live!: () => void;
    const isLive = new Promise<void>((r) => {
      live = r;
    });
    const app = mount(() => ({
      name: "test",
      bus: b,
      head: async () => 50,
      async page() {
        // Replay is done once this returns empty; the stream goes live after.
        setTimeout(live, 20);
        return [];
      },
      visible: () => true,
      frame: (r) => `id: ${r.id}\nevent: row\ndata: {}\n\n`,
    }));
    const res = await app.request("/stream");
    const reading = read(res, (t) => sentIds(t).includes(51));
    await isLive;
    // A late notification for a row before the start, then a new one.
    b.emit({ id: 49 });
    b.emit({ id: 51 });
    expect(sentIds(await reading)).toEqual([50, 51]);
  });
});
