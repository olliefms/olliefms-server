import { and, eq } from "drizzle-orm";
import type { Principal } from "../auth/principal.js";
import type { Db } from "../db/client.js";
import { idempotencyKeys } from "../db/schema/index.js";
import { Problem } from "./problems.js";

export const principalKey = (p: Principal) =>
  p.kind === "user" || p.kind === "apikey" || p.kind === "agent"
    ? `${p.kind}:${p.userId}`
    : p.kind === "device"
      ? `device:${p.deviceId}`
      : "anonymous";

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
  const existing = await db.query.idempotencyKeys.findFirst({
    where: and(eq(idempotencyKeys.key, key), eq(idempotencyKeys.principalId, pid)),
  });
  if (existing) {
    if (existing.method !== method || existing.path !== path) {
      throw new Problem(
        422,
        "idempotency-mismatch",
        "Idempotency Key Reused",
        "This key was used for a different request",
      );
    }
    return { status: existing.status, body: existing.body };
  }
  const result = await run();
  await db
    .insert(idempotencyKeys)
    .values({ key, principalId: pid, method, path, status: result.status, body: result.body as object })
    .onConflictDoNothing();
  return result;
}
