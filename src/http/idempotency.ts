import { and, eq } from "drizzle-orm";
import type { Principal } from "../auth/principal.js";
import type { Db } from "../db/client.js";
import { idempotencyKeys } from "../db/schema/index.js";
import { idempotencyInProgress, idempotencyMismatch } from "./problems.js";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export type IdempotentResult = { status: number; body: unknown };

export const principalKey = (p: Principal) =>
  p.kind === "user" || p.kind === "apikey"
    ? `${p.kind}:${p.userId}`
    : p.kind === "device"
      ? `device:${p.deviceId}`
      : "anonymous";

// The key row is written in the action's own transaction, so the action's
// writes and its recorded response commit or roll back together. A request
// with the same key waits on the insert until that transaction ends, then
// replays the committed response or, after a rollback, runs itself. No
// in-progress row is ever committed, so a crash cannot strand the key.
export async function replayOrRun(
  db: Db,
  key: string | undefined,
  principal: Principal,
  method: string,
  path: string,
  run: (tx: Db) => Promise<IdempotentResult>,
): Promise<IdempotentResult> {
  if (!key) return db.transaction((tx) => run(tx));
  const pid = principalKey(principal);
  const where = and(eq(idempotencyKeys.key, key), eq(idempotencyKeys.principalId, pid));
  return db.transaction(async (tx) => {
    const reserved = await tx
      .insert(idempotencyKeys)
      .values({ key, principalId: pid, method, path, status: 0, body: {} })
      .onConflictDoNothing()
      .returning({ key: idempotencyKeys.key });
    if (reserved.length === 0) {
      const [existing] = await tx.select().from(idempotencyKeys).where(where).for("update");
      // Nothing deletes a key row inside its TTL. A row that is gone was pruned.
      if (!existing) throw idempotencyInProgress("The key was released; retry the request");
      const stale = Date.now() - existing.createdAt.getTime() > IDEMPOTENCY_TTL_MS;
      if (!stale) {
        // Status 0 is only committed by servers older than this change.
        if (existing.status === 0) throw idempotencyInProgress();
        if (existing.method !== method || existing.path !== path) throw idempotencyMismatch();
        return { status: existing.status, body: existing.body };
      }
    }
    const result = await run(tx);
    await tx
      .update(idempotencyKeys)
      .set({ method, path, status: result.status, body: result.body as object, createdAt: new Date() })
      .where(where);
    return result;
  });
}
