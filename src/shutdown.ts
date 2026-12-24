import type { Server } from "node:http";

// Stopping without anybody noticing. Whatever runs the server (Cloud Run,
// Docker, Kubernetes) sends a stop signal and, ten seconds later or more, kills
// it. In that time: no new connection is taken, live streams end as finished
// answers, requests in hand are answered, and the job in hand is finished. A job
// that takes longer is taken up again by another instance once its lease lapses.
export const REQUESTS_MS = 6_000;
export const ALL_MS = 9_000;

function within(ms: number, work: Promise<unknown>): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    work.then(done, (err) => {
      console.error("stopping:", err);
      done();
    });
  });
}

// Safe to call again: a second signal waits for the first one's work.
export function shutDownOf(opts: {
  server: Pick<Server, "close" | "closeIdleConnections">;
  windDown: () => void;
  stop: () => Promise<void>;
  requestsMs?: number;
  allMs?: number;
}): () => Promise<void> {
  const { requestsMs = REQUESTS_MS, allMs = ALL_MS } = opts;
  let stopped: Promise<void> | undefined;
  const run = async () => {
    const started = Date.now();
    const answered = new Promise<void>((resolve) => {
      // close() ends the connections idle now. One that becomes idle later would
      // be kept for its client's next request, which must go elsewhere.
      const sweep = setInterval(() => opts.server.closeIdleConnections(), 50);
      opts.server.close(() => {
        clearInterval(sweep);
        resolve();
      });
    });
    opts.windDown();
    if (!(await within(requestsMs, answered)))
      console.warn(`stopping: requests still open after ${requestsMs / 1000} s are cut off`);
    // Requests need the database, so it is let go only after them.
    if (!(await within(Math.max(0, allMs - (Date.now() - started)), opts.stop())))
      console.warn("stopping: a job in hand was left, for another instance to take up again");
  };
  return () => {
    stopped ??= run();
    return stopped;
  };
}
