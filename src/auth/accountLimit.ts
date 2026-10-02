import { eq, type SQLWrapper, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { user as userTable } from "../db/schema/index.js";

// After n failed attempts the next one waits min(15 minutes, 2^(n-1) seconds).
// n = 1 waits 1 second. n >= 11 waits 900 seconds.
export const BACKOFF_CAP_SECONDS = 15 * 60;

type SqlDb = {
  execute: (query: SQLWrapper) => Promise<{ rows?: Record<string, unknown>[] } | unknown>;
};

function firstRow(result: unknown): Record<string, unknown> | undefined {
  if (!result || typeof result !== "object" || !("rows" in result)) return undefined;
  const rows = (result as { rows?: unknown }).rows;
  if (!Array.isArray(rows)) return undefined;
  return rows[0] as Record<string, unknown> | undefined;
}

export function accountKeyForUser(userId: string): string {
  return `acct:${userId}`;
}

export async function resolveSignInKey(
  db: Db,
  kind: "username" | "email",
  normalized: string,
): Promise<string> {
  if (kind === "username") {
    const [row] = await db
      .select({ id: userTable.id })
      .from(userTable)
      .where(eq(userTable.username, normalized))
      .limit(1);
    return row ? accountKeyForUser(row.id) : `name:${normalized}`;
  }
  const [row] = await db
    .select({ id: userTable.id })
    .from(userTable)
    .where(sql`lower(${userTable.email}) = ${normalized}`)
    .limit(1);
  return row ? accountKeyForUser(row.id) : `mail:${normalized}`;
}

export async function failureIsBlocked(db: SqlDb, key: string): Promise<boolean> {
  const result = await db.execute(
    sql`select next_allowed_at > now() as blocked from auth_failure where key = ${key}`,
  );
  return firstRow(result)?.blocked === true;
}

// One statement. A row that is already inside its wait is left as it is.
// Moving the deadline forward on every request would never let it end.
export async function recordFailure(db: SqlDb, key: string): Promise<void> {
  await db.execute(sql`
    insert into auth_failure (key, failures, next_allowed_at)
    values (${key}, 1, now() + make_interval(secs => 1))
    on conflict (key) do update set
      failures = case
        when auth_failure.next_allowed_at > now() then auth_failure.failures
        else auth_failure.failures + 1
      end,
      next_allowed_at = case
        when auth_failure.next_allowed_at > now() then auth_failure.next_allowed_at
        else now() + make_interval(secs => least(
          ${BACKOFF_CAP_SECONDS},
          power(2, least(auth_failure.failures, 10))::int
        ))
      end
  `);
}

export async function resetFailures(db: SqlDb, key: string): Promise<void> {
  await db.execute(sql`delete from auth_failure where key = ${key}`);
}
