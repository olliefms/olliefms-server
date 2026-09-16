import type pg from "pg";

const CHANNEL = "olliefms_events";
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

export async function startListener(pool: pg.Pool, onEventId: (id: number) => void) {
  let stopped = false;
  let client: pg.PoolClient | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let backoffMs = INITIAL_BACKOFF_MS;

  const notificationHandler = (msg: pg.Notification) => {
    if (msg.channel === CHANNEL && msg.payload) onEventId(Number(msg.payload));
  };

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void connect();
    }, backoffMs);
    reconnectTimer.unref?.();
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  };

  const errorHandler = (err: Error) => {
    console.error("events listener connection error", err);
    const broken = client;
    client = undefined;
    broken?.release(true);
    scheduleReconnect();
  };

  async function connect() {
    if (stopped) return;
    try {
      const c = await pool.connect();
      await c.query(`LISTEN ${CHANNEL}`);
      c.on("notification", notificationHandler);
      c.on("error", errorHandler);
      client = c;
      backoffMs = INITIAL_BACKOFF_MS;
    } catch (err) {
      console.error("events listener failed to connect", err);
      scheduleReconnect();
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
      if (client) {
        client.off("notification", notificationHandler);
        client.off("error", errorHandler);
        await client.query(`UNLISTEN ${CHANNEL}`).catch(() => {});
        client.release();
        client = undefined;
      }
    },
  };
}
