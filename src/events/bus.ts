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
  // NOTIFYs arrive in commit order, and writeEvent makes commit order id order.
  // Each one is loaded and handed out only after the one before it, so a
  // subscriber never sees an id before a smaller one, and a failed load reports
  // its gap before any later event goes out. A stream's Last-Event-ID is the
  // last frame it wrote, so out-of-order delivery would let it skip an event.
  let queue: Promise<void> = Promise.resolve();
  // A step that throws must not stop the steps queued after it.
  const enqueue = (step: () => unknown) => {
    queue = queue
      .then(async () => {
        await step();
      })
      .catch((err: unknown) => {
        console.error("events bus failed to deliver", err);
      });
    return queue;
  };
  const deliver = async (id: number) => {
    let row: EventRow | undefined;
    try {
      row = await db.query.events.findFirst({ where: eq(events.id, id) });
    } catch (err) {
      console.error("events listener failed to load event", err);
      gap();
      return;
    }
    if (row) for (const s of [...subs]) s.fn(row);
  };
  const listener = await startListener(
    pool,
    (id) => enqueue(() => deliver(id)),
    // Ordered after loads already queued, so it lands after what they send.
    () => void enqueue(gap),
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
