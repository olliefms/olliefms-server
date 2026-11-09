import { eq } from "drizzle-orm";
import type pg from "pg";
import type { Db } from "../db/client.js";
import { events } from "../db/schema/index.js";
import type { EventRow } from "./journal.js";
import { startListener } from "./listener.js";
import type { EventBus } from "./stream.js";

type Subscriber = { fn: (e: EventRow) => void; onGap: (() => void) | undefined };

export async function createEventBus(
  db: Db,
  pool: pg.Pool,
): Promise<EventBus & { subscriberCount(): number; stop(): Promise<void> }> {
  const subs = new Set<Subscriber>();
  // A subscriber that missed an event cannot get it from the bus again. It is
  // told, and resumes from the events table by id.
  const gap = () => {
    for (const s of [...subs]) s.onGap?.();
  };
  const listener = await startListener(
    pool,
    async (id) => {
      let row: EventRow | undefined;
      try {
        row = await db.query.events.findFirst({ where: eq(events.id, id) });
      } catch (err) {
        console.error("events listener failed to load event", err);
        gap();
        return;
      }
      if (row) for (const s of subs) s.fn(row);
    },
    gap,
  );
  return {
    subscribe: (fn, onGap) => {
      const s: Subscriber = { fn, onGap };
      subs.add(s);
      return () => subs.delete(s);
    },
    subscriberCount: () => subs.size,
    stop: () => listener.stop(),
  };
}
