import { PgTransaction } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.js";
import { lastEventIdOf, writeInIdOrder } from "../events/journal.js";
import { enqueue } from "../jobs/queue.js";
import type { NotificationTypeName, Target } from "./catalog.js";

export const FANOUT_JOB = "notifications.fanout";

export type Raised = {
  type: NotificationTypeName;
  entity: { kind: string; id: string };
  // What the notification says, as every recipient sees it. Small: ids,
  // numbers and names, never a whole record.
  data: Record<string, unknown>;
  target: Target;
  // What makes it one notification per recipient: a fanout that runs twice,
  // or a cause raised twice, inserts nothing more.
  key: string;
};

// Raises a notification (decision N2). In the causing write's transaction it
// queues one notifications.fanout job, which works out the recipients after
// commit and inserts a row for each. The job is queued at commit after the
// transaction's events, so it carries the id of the event written just
// before it (call raiseNotification after that writeEvent). A rolled-back
// write raises nothing.
export function raiseNotification(tx: Db, n: Raised): void {
  if (!(tx instanceof PgTransaction)) {
    throw new Error("raiseNotification runs only inside the causing write's transaction");
  }
  const t = tx as Tx;
  writeInIdOrder(t, async (inner) => {
    await enqueue(inner, {
      kind: FANOUT_JOB,
      payload: { ...n, eventId: lastEventIdOf(t) },
      maxAttempts: 5,
    });
  });
}

// For a job (the daily compliance scan) that raises outside any causing write.
export async function raiseFromJob(db: Db, n: Raised): Promise<void> {
  await enqueue(db, { kind: FANOUT_JOB, payload: { ...n, eventId: null }, maxAttempts: 5 });
}
