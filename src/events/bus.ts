import { eq } from "drizzle-orm";
import type pg from "pg";
import type { Db } from "../db/client.js";
import { notification } from "../db/schema/index.js";
import type { NotificationRow } from "../notifications/create.js";
import { currentTenantId, runInTenant } from "../tenancy/context.js";
import { EVENTS_CHANNEL, NOTIFICATIONS_CHANNEL, startListener } from "./listener.js";
import { type NamedEventRow, readEvent } from "./names.js";
import type { RowBus } from "./sse.js";
import type { EventBus } from "./stream.js";

// A subscriber that subscribed as a tenant (a stream, in its request) gets
// that tenant's rows only; one that subscribed as system work, or with no
// tenant (the module host at boot), gets every tenant's, with the tenant.
type Subscriber<R> = {
  fn: (r: R, tenantId: string | undefined) => void;
  onGap: (() => void) | undefined;
  tenantId: string | undefined;
};

type Fanout<R> = RowBus<R> & {
  subscriberCount(): number;
  send(row: R, tenantId: string | undefined): void;
  gap(): void;
};

function fanout<R>(): Fanout<R> {
  const subs = new Set<Subscriber<R>>();
  return {
    subscribe: (fn, onGap) => {
      const s: Subscriber<R> = { fn, onGap, tenantId: currentTenantId() };
      subs.add(s);
      return () => subs.delete(s);
    },
    subscriberCount: () => subs.size,
    send: (row, tenantId) => {
      for (const s of [...subs]) {
        if (s.tenantId === undefined || tenantId === undefined || s.tenantId === tenantId)
          s.fn(row, tenantId);
      }
    },
    // A subscriber that missed a row cannot get it from the bus again. It is
    // told, and resumes from the table by id.
    gap: () => {
      for (const s of [...subs]) s.onGap?.();
    },
  };
}

export type NotificationBus = RowBus<NotificationRow>;

// The events bus, with the notifications bus beside it: one LISTEN connection
// for both channels.
export async function createEventBus(
  db: Db,
  pool: pg.Pool,
  // How an event is read once announced: by default with no program names, which
  // only the built-in identity provider knows.
  loadEvent = (id: number) => readEvent({ db }, id),
): Promise<
  EventBus & {
    subscriberCount(): number;
    stop(): Promise<void>;
    notifications: NotificationBus & { subscriberCount(): number };
  }
> {
  const eventSubs = fanout<NamedEventRow>();
  const notificationSubs = fanout<NotificationRow>();
  const gap = () => {
    eventSubs.gap();
    notificationSubs.gap();
  };
  // NOTIFYs arrive in commit order, and writeEvent and createNotification make
  // commit order id order. Each one is loaded and handed out only after the
  // one before it, so a subscriber never sees an id before a smaller one, and
  // a failed load reports its gap before any later row goes out. A stream's
  // Last-Event-ID is the last frame it wrote, so out-of-order delivery would
  // let it skip a row.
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
  const deliver =
    <R>(to: Fanout<R>, load: (id: number) => Promise<R | undefined>, what: string) =>
    async (id: number, tenantId: string | undefined) => {
      let row: R | undefined;
      try {
        // Read as the row's tenant: row-level security shows it to no other.
        row = tenantId ? await runInTenant(tenantId, () => load(id)) : await load(id);
      } catch (err) {
        // A lost row of one kind ends only that bus's subscribers: an events
        // stream has nothing to replay for a notification, nor the reverse.
        // A LISTEN outage loses both channels, so it ends both (gap above).
        console.error(`events listener failed to load ${what}`, err);
        to.gap();
        return;
      }
      if (row) to.send(row, tenantId);
    };
  const deliverEvent = deliver(eventSubs, loadEvent, "event");
  const deliverNotification = deliver(
    notificationSubs,
    (id) => db.query.notification.findFirst({ where: eq(notification.id, id) }),
    "notification",
  );
  const listener = await startListener(
    pool,
    {
      [EVENTS_CHANNEL]: (id, tenantId) => enqueue(() => deliverEvent(id, tenantId)),
      [NOTIFICATIONS_CHANNEL]: (id, tenantId) => enqueue(() => deliverNotification(id, tenantId)),
    },
    // Ordered after loads already queued, so it lands after what they send.
    () => void enqueue(gap),
  );
  return {
    subscribe: eventSubs.subscribe,
    subscriberCount: eventSubs.subscriberCount,
    notifications: {
      subscribe: notificationSubs.subscribe,
      subscriberCount: notificationSubs.subscriberCount,
    },
    stop: () => listener.stop(),
  };
}
