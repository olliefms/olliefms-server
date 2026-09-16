import { and, eq, lt } from "drizzle-orm";
import type { Principal } from "../auth/principal.js";
import type { Db } from "../db/client.js";
import { idempotencyKeys } from "../db/schema/index.js";
import { idempotencyInProgress, idempotencyMismatch } from "./problems.js";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export const principalKey = (p: Principal) =>
  p.kind === "user" || p.kind === "apikey" || p.kind === "agent"
    ? `${p.kind}:${p.userId}`
    : p.kind === "device"
      ? `device:${p.deviceId}`
      : "anonymous";

async function finalize(
  db: Db,
  key: string,
  pid: string,
  run: () => Promise<{ status: number; body: unknown }>,
): Promise<{ status: number; body: unknown }> {
  try {
    const result = await run();
    await db
      .update(idempotencyKeys)
      .set({ status: result.status, body: result.body as object })
      .where(and(eq(idempotencyKeys.key, key), eq(idempotencyKeys.principalId, pid)));
    return result;
  } catch (err) {
    await db
      .delete(idempotencyKeys)
      .where(and(eq(idempotencyKeys.key, key), eq(idempotencyKeys.principalId, pid)));
    throw err;
  }
}

export async function replayOrRun(
  db: Db,
  key: string | undefined,
  principal: Principal,
  method: string,
  path: string,
  run: () => Promise<{ status: number; body: unknown }>,
): Promise<{ status: number; body: unknown }> {
  if (!key) return run();
  const pid = principalKey(principal);

  const reserved = await db
    .insert(idempotencyKeys)
    .values({ key, principalId: pid, method, path, status: 0, body: {} })
    .onConflictDoNothing()
    .returning();
  if (reserved.length > 0) return finalize(db, key, pid, run);

  const existing = await db.query.idempotencyKeys.findFirst({
    where: and(eq(idempotencyKeys.key, key), eq(idempotencyKeys.principalId, pid)),
  });
  // Row vanished between the failed insert and this read (e.g. the reserver's request failed
  // and deleted it); retry from the top so we either reserve it ourselves or see its new state.
  if (!existing) return replayOrRun(db, key, principal, method, path, run);

  const isStale = Date.now() - existing.createdAt.getTime() > IDEMPOTENCY_TTL_MS;
  if (isStale) {
    const reclaimed = await db
      .update(idempotencyKeys)
      .set({ method, path, status: 0, body: {}, createdAt: new Date() })
      .where(
        and(
          eq(idempotencyKeys.key, key),
          eq(idempotencyKeys.principalId, pid),
          lt(idempotencyKeys.createdAt, new Date(Date.now() - IDEMPOTENCY_TTL_MS)),
        ),
      )
      .returning();
    if (reclaimed.length > 0) return finalize(db, key, pid, run);
    // Someone else reclaimed or refreshed it first; re-evaluate against its current state.
    return replayOrRun(db, key, principal, method, path, run);
  }

  if (existing.status === 0) throw idempotencyInProgress();
  if (existing.method !== method || existing.path !== path) throw idempotencyMismatch();
  return { status: existing.status, body: existing.body };
}
