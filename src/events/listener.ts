import type pg from "pg";
import { withoutQueryTimeLimit } from "../db/timeLimit.js";

export const EVENTS_CHANNEL = "olliefms_events";
export const NOTIFICATIONS_CHANNEL = "olliefms_notifications";
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

// A notification's payload is `<tenant id>:<row id>` (migration 0046), or a
// bare row id from a trigger older than tenancy.
type OnId = (id: number, tenantId: string | undefined) => unknown;

export function parsePayload(payload: string): { id: number; tenantId: string | undefined } {
  const at = payload.lastIndexOf(":");
  if (at < 0) return { id: Number(payload), tenantId: undefined };
  return { id: Number(payload.slice(at + 1)), tenantId: payload.slice(0, at) };
}

// One connection listens on every channel given: a function alone is the
// events channel's handler. NOTIFYs on all of them arrive in commit order.
// onGap runs when LISTEN comes back after it was down: after a dropped
// connection, or after a first connect that failed. NOTIFYs sent while it was
// down are gone, on every channel, so subscribers must resume from the tables.
export async function startListener(
  pool: pg.Pool,
  handlers: OnId | Record<string, OnId>,
  onGap: () => void = () => {},
) {
  const byChannel: Record<string, OnId> =
    typeof handlers === "function" ? { [EVENTS_CHANNEL]: handlers } : handlers;
  const channels = Object.keys(byChannel);
  if (channels.length === 0) throw new Error("events listener needs a channel");
  // One query, so the session's LISTENs start together.
  const listen = channels.map((channel) => `LISTEN ${channel}`).join("; ");
  const unlisten = channels.map((channel) => `UNLISTEN ${channel}`).join("; ");
  let stopped = false;
  let missedNotifications = false;
  let client: pg.PoolClient | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let backoffMs = INITIAL_BACKOFF_MS;

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void connect();
    }, backoffMs);
    reconnectTimer.unref?.();
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  };

  function detach(
    c: pg.PoolClient,
    notificationHandler: (msg: pg.Notification) => void,
    errorHandler: (err: Error) => void,
  ) {
    c.off("notification", notificationHandler);
    c.off("error", errorHandler);
  }

  async function connect() {
    if (stopped) return;
    let c: pg.PoolClient;
    try {
      c = await pool.connect();
    } catch (err) {
      console.error("events listener failed to connect", err);
      missedNotifications = true;
      scheduleReconnect();
      return;
    }
    if (stopped) {
      c.release();
      return;
    }
    try {
      await c.query(listen);
    } catch (err) {
      console.error("events listener failed to LISTEN", err);
      missedNotifications = true;
      c.release(true);
      scheduleReconnect();
      return;
    }
    if (stopped) {
      await c.query(unlisten).catch(() => {});
      c.release();
      return;
    }

    const notificationHandler = (msg: pg.Notification) => {
      const onId = Object.hasOwn(byChannel, msg.channel) ? byChannel[msg.channel] : undefined;
      if (!onId || !msg.payload) return;
      // The callback is async. A rejection here used to be unhandled, and Node
      // exits on that. The client resumes from Last-Event-ID.
      // then() catches a sync throw as well as a rejected promise.
      // pg calls back in the context that opened the connection, which may
      // have been a list's: its time limit is not ours.
      void Promise.resolve()
        .then(() => {
          const { id, tenantId } = parsePayload(msg.payload as string);
          return withoutQueryTimeLimit(() => onId(id, tenantId));
        })
        .catch((err: unknown) => {
          console.error("events listener failed to handle notification", err);
        });
    };
    const errorHandler = (err: Error) => {
      if (client !== c) return; // stale handler from an already-replaced connection
      console.error("events listener connection error", err);
      client = undefined;
      missedNotifications = true;
      detach(c, notificationHandler, errorHandler);
      c.release(true);
      scheduleReconnect();
    };
    c.on("notification", notificationHandler);
    c.on("error", errorHandler);

    client = c;
    backoffMs = INITIAL_BACKOFF_MS;
    if (missedNotifications) {
      missedNotifications = false;
      try {
        onGap();
      } catch (err) {
        console.error("events listener gap handler failed", err);
      }
    }
  }

  await connect();

  return {
    stop: async () => {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      const c = client;
      client = undefined;
      if (c) {
        c.removeAllListeners("notification");
        c.removeAllListeners("error");
        await c.query(unlisten).catch(() => {});
        c.release();
      }
    },
    backendPid: async (): Promise<number> => {
      if (!client) throw new Error("events listener is not connected");
      const res = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
      const pid = res.rows[0]?.pid;
      if (pid === undefined) throw new Error("could not determine backend pid");
      return pid;
    },
  };
}
