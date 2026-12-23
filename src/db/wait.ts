import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

// Boot waits here for a database that is not answering yet: one that starts
// beside the server, or a name that still leads to the address it had before
// (seen with macOS containers). Each try is a new connection, so the name is
// looked up again. A refusal that waiting does not change (a wrong password, no
// such database) fails boot at once.
const NOT_THERE_YET = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENOTFOUND",
  "EAI_AGAIN",
  // The database is starting up, shutting down or recovering, or is full, as it
  // can be while connections from before a restart linger.
  "57P01",
  "57P02",
  "57P03",
  "53300",
]);
const TRY_MS = 5_000;
const PAUSE_MS = 1_000;

// Why a try failed, when trying again may help; otherwise null. node-postgres
// gives its own timeout, and a connection closed while it was being made, no code.
export function notThereYet(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  // A name with several addresses: one that may still answer is enough.
  if (err instanceof AggregateError) return err.errors.map(notThereYet).find((why) => why !== null) ?? null;
  const { code, syscall } = err as { code?: unknown; syscall?: unknown };
  // The socket file of a database that has not started. Not a missing certificate.
  if (code === "ENOENT" && syscall === "connect") return code;
  if (typeof code === "string") return NOT_THERE_YET.has(code) ? code : null;
  return /^(timeout expired|Connection terminated)/.test(err.message) ? "no answer" : null;
}

async function tryOnce(url: string, ms: number): Promise<void> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: ms });
  // One that drops after it failed must not end the process.
  client.on("error", () => {});
  try {
    await client.connect();
  } finally {
    // A peer that never closes its side must not hold boot up.
    await Promise.race([client.end().catch(() => {}), sleep(PAUSE_MS)]);
  }
}

export async function waitForDatabase(
  url: string,
  seconds: number,
  opts: { attempt?: (ms: number) => Promise<void>; pauseMs?: number; log?: (line: string) => void } = {},
): Promise<void> {
  const { attempt = (ms) => tryOnce(url, ms), pauseMs = PAUSE_MS, log = console.log } = opts;
  if (seconds === 0) return;
  const until = Date.now() + seconds * 1_000;
  let waited = false;
  for (;;) {
    try {
      await attempt(Math.max(1, Math.min(TRY_MS, until - Date.now())));
      if (waited) log("the database answers");
      return;
    } catch (err) {
      const why = notThereYet(err);
      if (!why || Date.now() + pauseMs >= until) throw err;
      if (!waited) log(`waiting up to ${seconds} seconds for the database (${why})`);
      waited = true;
    }
    await sleep(pauseMs);
  }
}
