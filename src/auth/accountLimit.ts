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

export function deviceFailureKey(deviceSessionId: string): string {
  return `dev:${deviceSessionId}`;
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

export type FailureCharge =
  | { ok: false }
  | { ok: true; failures: number; prior: { failures: number; nextAllowedAt: Date | string } | null };

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)))
    return Number(value);
  return undefined;
}

// One statement. A row already inside its wait is left unchanged and comes
// back as ok: false, so the caller does not hash. A crash after ok: true
// keeps the failure. The prior values let a non-failure put the row back.
export async function chargeFailure(db: SqlDb, key: string): Promise<FailureCharge> {
  const result = await db.execute(sql`
    with previous as (
      select failures, next_allowed_at
      from auth_failure
      where key = ${key}
      for update
    ),
    charged as (
      insert into auth_failure (key, failures, next_allowed_at)
      select
        ${key},
        coalesce(previous.failures, 0) + 1,
        now() + make_interval(secs => least(
          ${BACKOFF_CAP_SECONDS},
          power(2, least(coalesce(previous.failures, 0), 10))::int
        ))
      from (select 1) as one
      left join previous on true
      where previous.failures is null or previous.next_allowed_at <= now()
      on conflict (key) do update set
        failures = auth_failure.failures + 1,
        next_allowed_at = now() + make_interval(secs => least(
          ${BACKOFF_CAP_SECONDS},
          power(2, least(auth_failure.failures, 10))::int
        ))
      where auth_failure.next_allowed_at <= now()
      returning failures
    )
    select
      charged.failures as failures,
      previous.failures as old_failures,
      previous.next_allowed_at as old_next
    from charged
    left join previous on true
  `);
  const row = firstRow(result);
  const failures = asNumber(row?.failures);
  if (failures === undefined) return { ok: false };
  const oldFailures = asNumber(row?.old_failures);
  const oldNext = row?.old_next;
  const prior =
    oldFailures !== undefined && (oldNext instanceof Date || typeof oldNext === "string")
      ? { failures: oldFailures, nextAllowedAt: oldNext }
      : null;
  return { ok: true, failures, prior };
}

export async function undoCharge(db: SqlDb, key: string, charge: FailureCharge): Promise<void> {
  if (!charge.ok) return;
  if (!charge.prior) {
    await db.execute(sql`delete from auth_failure where key = ${key} and failures = ${charge.failures}`);
    return;
  }
  await db.execute(sql`
    update auth_failure
    set failures = ${charge.prior.failures}, next_allowed_at = ${charge.prior.nextAllowedAt}
    where key = ${key} and failures = ${charge.failures}
  `);
}

export async function resetFailures(db: SqlDb, key: string): Promise<void> {
  await db.execute(sql`delete from auth_failure where key = ${key}`);
}
