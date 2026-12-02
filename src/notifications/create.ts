import { sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.js";
import { notification } from "../db/schema/index.js";
import { EVENTS_WRITE_LOCK } from "../events/journal.js";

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
// visible after a higher one. It takes the events write lock, held to commit,
// so notification-writing transactions commit in id order, the same as events
// (src/events/journal.ts). The lock is reentrant within the transaction, and
// writers serialize from it until commit: call this last, just before
// writeEvent.
export async function createNotification(tx: Db, n: NewNotification): Promise<NotificationRow> {
  if (!(tx instanceof PgTransaction)) {
    throw new Error("createNotification runs only inside the causing write's transaction");
  }
  await tx.execute(sql`select pg_advisory_xact_lock(${EVENTS_WRITE_LOCK}::bigint)`);
  const rows = await tx
    .insert(notification)
    .values({
      recipientPrincipalId: n.recipient,
      type: n.type,
      entityKind: n.entity?.kind ?? null,
      entityId: n.entity?.id ?? null,
      payload: n.payload ?? {},
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createNotification: insert returned no row");
  return row;
}
