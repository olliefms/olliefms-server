import { eq } from "drizzle-orm";
import type pg from "pg";
import type { Db } from "../db/client.js";
import { events } from "../db/schema/index.js";
import type { EventRow } from "./journal.js";
import { startListener } from "./listener.js";
import type { EventBus } from "./stream.js";

export async function createEventBus(
  db: Db,
  pool: pg.Pool,
): Promise<EventBus & { subscriberCount(): number; stop(): Promise<void> }> {
  const subs = new Set<(e: EventRow) => void>();
  const listener = await startListener(pool, async (id) => {
    try {
      const row = await db.query.events.findFirst({ where: eq(events.id, id) });
      if (row) for (const fn of subs) fn(row);
    } catch (err) {
      console.error("events listener failed to load event", err);
    }
  });
  return {
    subscribe: (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    subscriberCount: () => subs.size,
    stop: () => listener.stop(),
  };
}
