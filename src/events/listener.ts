import type pg from "pg";

export async function startListener(pool: pg.Pool, onEventId: (id: number) => void) {
  const client = await pool.connect();
  await client.query("LISTEN olliefms_events");
  const handler = (msg: pg.Notification) => {
    if (msg.channel === "olliefms_events" && msg.payload) onEventId(Number(msg.payload));
  };
  client.on("notification", handler);
  return {
    stop: async () => {
      client.off("notification", handler);
      await client.query("UNLISTEN olliefms_events").catch(() => {});
      client.release();
    },
  };
}
