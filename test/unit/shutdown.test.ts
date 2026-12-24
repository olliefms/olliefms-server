import { Agent, createServer, get, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { shutDownOf } from "../../src/shutdown.js";

async function serving(
  answerAfterMs: number,
): Promise<{ server: Server; ask: (agent?: Agent) => Promise<number> }> {
  const server = createServer((_req, res) => {
    setTimeout(() => res.end("ok"), answerAfterMs);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    server,
    ask: (agent) =>
      new Promise((done) => {
        get({ port, host: "127.0.0.1", ...(agent ? { agent } : {}) }, (res) => {
          res.resume();
          done(res.statusCode ?? 0);
        }).on("error", () => done(0));
      }),
  };
}

describe("stopping", () => {
  it("answers whoever still comes for a moment, then what is in hand, then lets the database go", async () => {
    const { server, ask } = await serving(300);
    const order: string[] = [];
    server.on("request", (_req, res) => res.on("finish", () => order.push("answered")));
    const shutDown = shutDownOf({
      server,
      windDown: () => order.push("no new jobs"),
      endStreams: () => order.push("streams end"),
      stop: async () => {
        order.push("stop");
      },
      lingerMs: 100,
    });
    const early = ask();
    await sleep(100);
    const stopped = shutDown();
    await sleep(50);
    // Asked after the signal, answered after the door is shut.
    const late = ask();
    await sleep(200);
    expect(await ask()).toBe(0);
    expect(await Promise.all([early, late])).toEqual([200, 200]);
    await stopped;
    expect(order).toEqual(["no new jobs", "streams end", "answered", "answered", "stop"]);
  });

  it("cuts off nobody who keeps a connection for the next request", async () => {
    const { server, ask } = await serving(5);
    const shutDown = shutDownOf({
      server,
      windDown: () => {},
      endStreams: () => {},
      stop: async () => {},
      lingerMs: 300,
    });
    const agent = new Agent({ keepAlive: true });
    let on = true;
    const answers: number[] = [];
    const callers = Array.from({ length: 8 }, async () => {
      while (on) answers.push(await ask(agent));
    });
    await sleep(100);
    const stopped = shutDown();
    // The load balancer has moved on before the door shuts.
    await sleep(200);
    on = false;
    await Promise.all([...callers, stopped]);
    agent.destroy();
    expect(answers.length).toBeGreaterThan(50);
    expect(new Set(answers)).toEqual(new Set([200]));
  });

  it("does not wait for a connection nothing was asked on", async () => {
    const { server } = await serving(0);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const shutDown = shutDownOf({
      server,
      windDown: () => {},
      endStreams: () => {},
      stop: async () => {},
      lingerMs: 50,
    });
    const spare = connect((server.address() as AddressInfo).port, "127.0.0.1").on("error", () => {});
    await sleep(100);
    const started = Date.now();
    await shutDown();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    spare.destroy();
  });

  it("waits only so long for a request, then for a job, and does it all once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, ask } = await serving(60_000);
    const stop = vi.fn(() => new Promise<void>(() => {}));
    const shutDown = shutDownOf({
      server,
      windDown: () => {},
      endStreams: () => {},
      stop,
      lingerMs: 50,
      requestsMs: 150,
      allMs: 300,
    });
    void ask();
    await sleep(100);
    const started = Date.now();
    await Promise.all([shutDown(), shutDown()]);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(stop).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
    server.closeAllConnections();
  });
});
