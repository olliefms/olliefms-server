import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

// Stopping without anybody noticing. Whatever runs the server (Cloud Run,
// Docker, Kubernetes) sends a stop signal and, ten seconds later or more, kills
// it. In that time:
// - for LINGER_MS it goes on as before, because a load balancer may still send
//   requests here, but each answer asks its client to use another connection;
// - then no new connection is taken and live streams end as finished answers;
// - requests in hand are answered, and the job in hand is finished. A job that
//   takes longer is taken up again by another instance once its lease lapses.
export const LINGER_MS = 1_000;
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

// Made as the server starts, since it keeps count of what is open. What it
// returns stops the server; a second signal waits for the first one's work.
export function shutDownOf(opts: {
  server: Server;
  // Takes no new job.
  windDown: () => void;
  endStreams: () => void;
  stop: () => Promise<void>;
  lingerMs?: number;
  requestsMs?: number;
  allMs?: number;
}): () => Promise<void> {
  const { server, lingerMs = LINGER_MS, requestsMs = REQUESTS_MS, allMs = ALL_MS } = opts;
  let stopping = false;
  let stopped: Promise<void> | undefined;
  const answers = new Set<ServerResponse>();
  // Connections nothing was ever asked on, as browsers and proxies keep ready.
  // Node counts them as busy.
  const unused = new Set<Socket>();
  const lastOnItsConnection = (res: ServerResponse) => {
    if (!res.headersSent) res.setHeader("connection", "close");
  };
  server.prependListener("request", (req: IncomingMessage, res: ServerResponse) => {
    unused.delete(req.socket);
    answers.add(res);
    res.once("close", () => answers.delete(res));
    if (stopping) lastOnItsConnection(res);
  });
  server.on("connection", (socket: Socket) => {
    unused.add(socket);
    socket.once("close", () => unused.delete(socket));
  });

  const run = async () => {
    const started = Date.now();
    const left = (until: number) => Math.max(0, started + until - Date.now());
    stopping = true;
    for (const res of answers) lastOnItsConnection(res);
    opts.windDown();
    await new Promise((resolve) => setTimeout(resolve, lingerMs));
    const answered = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    for (const socket of unused) socket.destroy();
    opts.endStreams();
    // A connection whose last answer had begun before the signal.
    const sweep = setInterval(() => server.closeIdleConnections(), 50);
    if (!(await within(left(requestsMs), answered)))
      console.warn(`stopping: requests still open after ${requestsMs / 1000} s are cut off`);
    clearInterval(sweep);
    // Requests need the database, so it is let go only after them.
    if (!(await within(left(allMs), opts.stop())))
      console.warn("stopping: a job in hand was left, for another instance to take up again");
  };
  return () => {
    stopped ??= run();
    return stopped;
  };
}
