import { createServer, get, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { shutDownOf } from "../../src/shutdown.js";

async function serving(answerAfterMs: number): Promise<{ server: Server; ask: () => Promise<number> }> {
  const server = createServer((_req, res) => {
    setTimeout(() => res.end("ok"), answerAfterMs);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    server,
    ask: () =>
      new Promise((done) => {
        get({ port, host: "127.0.0.1" }, (res) => {
          res.resume();
          done(res.statusCode ?? 0);
        }).on("error", () => done(0));
      }),
  };
}

describe("stopping", () => {
  it("answers the request in hand before it lets the database go, and takes no other", async () => {
    const { server, ask } = await serving(300);
    const order: string[] = [];
    const asked = ask().then((status) => order.push(`answered ${status}`));
    await sleep(100);
    const stopped = shutDownOf({
      server,
      windDown: () => order.push("wind down"),
      stop: async () => {
        order.push("stop");
      },
    })();
    expect(await ask()).toBe(0);
    await Promise.all([asked, stopped]);
    expect(order).toEqual(["wind down", "answered 200", "stop"]);
  });

  it("waits only so long for a request, then for a job, and does it all once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, ask } = await serving(60_000);
    void ask();
    await sleep(100);
    const stop = vi.fn(() => new Promise<void>(() => {}));
    const shutDown = shutDownOf({ server, windDown: () => {}, stop, requestsMs: 100, allMs: 250 });
    const started = Date.now();
    await Promise.all([shutDown(), shutDown()]);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(stop).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
    server.closeAllConnections();
  });
});
