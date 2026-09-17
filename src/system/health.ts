import { type SQLWrapper, sql } from "drizzle-orm";

const HEALTH_TIMEOUT_MS = 2000;

export type HealthDb = { execute: (query: string | SQLWrapper) => PromiseLike<unknown> };

export async function checkHealth(db: HealthDb): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      db.execute(sql`select 1`),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("health check timed out")), HEALTH_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
