import { and, eq, sql } from "drizzle-orm";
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

// How long a request waits for another request with the same key to finish
// before answering 409. Each waiter holds a pool connection, so this is bounded.
let keyWaitMs = 5_000;
export function setIdempotencyKeyWait(ms: number) {
  keyWaitMs = ms;
}

const LOCK_NOT_AVAILABLE = "55P03";
const isLockTimeout = (err: unknown): boolean => {
  for (let e: unknown = err; e && typeof e === "object"; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === LOCK_NOT_AVAILABLE) return true;
  }
  return false;
};

// The key row is written in the action's own transaction, so the action's
// writes and its recorded response commit or roll back together. A request
// with the same key waits on the insert until that transaction ends, then
// replays the committed response or, after a rollback, runs itself. No
// in-progress row is ever committed, so a crash cannot strand the key. A wait
// longer than keyWaitMs answers 409 idempotency-in-progress.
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
    // Bounds only the key wait. The previous value is restored before the action runs.
    const saved = await tx.execute<{ prev: string }>(
      sql`select current_setting('lock_timeout') as prev, set_config('lock_timeout', ${`${keyWaitMs}ms`}, true)`,
    );
    const previousLockTimeout = saved.rows[0]?.prev ?? "0";
    let claimed = false;
    try {
      // A conflicting row that is gone by the time it is read was pruned or
      // rolled back in between. Inserting again claims the key.
      for (let attempt = 0; attempt < 3 && !claimed; attempt++) {
        const reserved = await tx
          .insert(idempotencyKeys)
          .values({ key, principalId: pid, method, path, status: 0, body: {} })
          .onConflictDoNothing()
          .returning({ key: idempotencyKeys.key });
        if (reserved.length > 0) {
          claimed = true;
          break;
        }
        const [existing] = await tx.select().from(idempotencyKeys).where(where).for("update");
        if (!existing) continue;
        const stale = Date.now() - existing.createdAt.getTime() > IDEMPOTENCY_TTL_MS;
        if (stale) {
          claimed = true;
          break;
        }
        // Status 0 is only committed by servers older than this change.
        if (existing.status === 0) throw idempotencyInProgress();
        if (existing.method !== method || existing.path !== path) throw idempotencyMismatch();
        return { status: existing.status, body: existing.body };
      }
    } catch (err) {
      if (isLockTimeout(err)) throw idempotencyInProgress();
      throw err;
    }
    if (!claimed) throw idempotencyInProgress("The key was released; retry the request");
    await tx.execute(sql`select set_config('lock_timeout', ${previousLockTimeout}, true)`);
    const result = await run(tx);
    await tx
      .update(idempotencyKeys)
      .set({ method, path, status: result.status, body: result.body as object, createdAt: new Date() })
      .where(where);
    return result;
  });
}
