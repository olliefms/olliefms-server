import { PgTransaction } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.js";
import { notification } from "../db/schema/index.js";
import { writeInIdOrder } from "../events/journal.js";

export type NotificationRow = typeof notification.$inferSelect;

export type NewNotification = {
  // The recipient's principal id.
  recipient: string;
  // Free text. Which events notify whom is not defined here.
  type: string;
  entity?: { kind: string; id: string };
  payload?: Record<string, unknown>;
};

// The write that causes a notification creates it, in that write's own
// transaction, so a rolled-back write leaves none and sends none. It refuses
// the pool: a notification of its own would outlive a failed cause.
//
// The id is the notifications stream's cursor, so an id must never become
// visible after a higher one. Like an event, the row is queued and inserted at
// commit under the events write lock (writeInIdOrder, src/events/journal.ts),
// so notification-writing transactions commit in id order. Nothing is
// returned: the row does not exist until then. Call it anywhere in the
// transaction.
//
// The insert's foreign key takes a key-share lock on the recipient's principal
// row while the events lock is held. Nothing else may lock a principal row FOR
// UPDATE (or delete one), or the lock holder could wait on it (AGENTS.md).
export function createNotification(tx: Db, n: NewNotification): void {
  if (!(tx instanceof PgTransaction)) {
    throw new Error("createNotification runs only inside the causing write's transaction");
  }
  writeInIdOrder(tx as Tx, async (t) => {
    const rows = await t
      .insert(notification)
      .values({
        recipientPrincipalId: n.recipient,
        type: n.type,
        entityKind: n.entity?.kind ?? null,
        entityId: n.entity?.id ?? null,
        payload: n.payload ?? {},
      })
      .returning({ id: notification.id });
    if (!rows[0]) throw new Error("createNotification: insert returned no row");
  });
}
