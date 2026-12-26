import { and, eq, sql } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import { isSignedIn, type Principal, type PrincipalEnv } from "../core/auth/principal.js";
import type { Db, Tx } from "../db/client.js";
import { idempotencyKeys, type PrincipalFingerprint } from "../db/schema/index.js";
import { idempotencyInProgress, idempotencyMismatch, Problem } from "./problems.js";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

// For a route whose response is never recorded for a replay: an
// Idempotency-Key is refused with 400, with detail saying why.
export const refuseIdempotencyKey = (detail: string) =>
  createMiddleware<PrincipalEnv>(async (c, next) => {
    if (c.req.header("idempotency-key") !== undefined) {
      throw new Problem(400, "validation", "Validation Failed", detail);
    }
    return next();
  });

export type IdempotentResult = { status: number; body: unknown };

// One key space per principal, whatever credential it presents: its sessions,
// access tokens and device bearers share it, and the fingerprint below decides
// which of them may see a recorded response.
export const principalKey = (p: Principal) => (isSignedIn(p) ? `principal:${p.principalId}` : "anonymous");

// The records "own" reaches through: a driver profile, or a device's truck.
// truckId is recorded for a device only; absent means no truck.
export function fingerprintOf(p: Principal): PrincipalFingerprint {
  if (!isSignedIn(p)) return { scopes: [], driverProfileId: null };
  const scopes = [...p.scopes].sort();
  if (p.kind === "device") return { scopes, driverProfileId: null, truckId: p.truckId };
  return { scopes, driverProfileId: p.driverProfileId || null };
}

// Several credentials share a key row, and the stored response was masked and
// reach-checked for the one that ran the action. It goes only to a caller that
// holds each of those scopes by name, linked to the same records. A row from
// before trucks were recorded has no truck.
// A device is judged by its truck alone. A key row belongs to one device, which
// has one kind of credential, and the route's scope is checked before this: all
// that can differ is a feature its company switched off since, and a tablet
// sending again what it saved while out of signal must hear that it counted.
export function mayReplay(recorded: PrincipalFingerprint | null, caller: PrincipalFingerprint): boolean {
  if (!recorded) return false;
  return (
    recorded.driverProfileId === caller.driverProfileId &&
    (recorded.truckId ?? null) === (caller.truckId ?? null) &&
    (caller.truckId !== undefined || recorded.scopes.every((scope) => caller.scopes.includes(scope)))
  );
}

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
// longer than keyWaitMs answers 409 idempotency-in-progress. A caller that may
// not see the committed response gets 422 idempotency-mismatch, and the action
// does not run again.
//
// current: the caller's authority now (src/core/auth/authority.ts), judged
// first in the transaction, before the key is looked at. A refusal there
// answers before any replay, and a replay goes only to a caller whose current
// authority holds every scope the response was recorded for, so a key used
// before the caller lost a scope is no way back to what that scope showed.
// run is given that principal.
export async function replayOrRun<P extends Principal>(
  db: Db,
  key: string | undefined,
  principal: P,
  method: string,
  path: string,
  run: (tx: Tx, current: P) => Promise<IdempotentResult>,
  // For an action whose locks need a given isolation level. Left out, the
  // database's default applies.
  config?: Parameters<Db["transaction"]>[1],
  current?: (tx: Tx) => Promise<P>,
): Promise<IdempotentResult> {
  const now = async (tx: Tx) => (current ? current(tx) : principal);
  if (!key) return db.transaction(async (tx) => run(tx, await now(tx)), config);
  const pid = principalKey(principal);
  const where = and(eq(idempotencyKeys.key, key), eq(idempotencyKeys.principalId, pid));
  return db.transaction(async (tx) => {
    const acting = await now(tx);
    const caller = fingerprintOf(acting);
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
        if (!mayReplay(existing.principalFingerprint, caller)) {
          throw idempotencyMismatch(
            "This key's response was recorded for a caller whose scopes or driver link (or, for a device, truck) this credential does not match. The action was not run again.",
          );
        }
        return { status: existing.status, body: existing.body };
      }
    } catch (err) {
      if (isLockTimeout(err)) throw idempotencyInProgress();
      throw err;
    }
    if (!claimed) throw idempotencyInProgress("The key was released; retry the request");
    await tx.execute(sql`select set_config('lock_timeout', ${previousLockTimeout}, true)`);
    const result = await run(tx, acting);
    await tx
      .update(idempotencyKeys)
      .set({
        method,
        path,
        status: result.status,
        // An answer without a body (204) is null, which the column refuses.
        body: (result.body ?? {}) as object,
        principalFingerprint: caller,
        createdAt: new Date(),
      })
      .where(where);
    return result;
  }, config);
}
