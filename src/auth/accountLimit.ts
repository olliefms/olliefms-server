import { type SQLWrapper, sql } from "drizzle-orm";

// After n failed attempts the next one waits min(15 minutes, 2^(n-1) seconds).
// n = 1 waits 1 second. n >= 11 waits 900 seconds.
export const BACKOFF_CAP_SECONDS = 15 * 60;
export const USERNAME_KEY_MAX = 64;
// RFC 5321 maximum mailbox length. A longer address is not a limiter key.
export const EMAIL_KEY_MAX = 254;
// Eligible once next_allowed_at is at least this far in the past. A caller who
// retries at the deadline keeps the row inside 15 minutes, so it stays.
export const FAILURE_PRUNE_AFTER_SECONDS = 24 * 60 * 60;
// One charge deletes at most this many eligible rows.
export const FAILURE_PRUNE_BATCH = 32;

type SqlDb = {
  execute: (query: SQLWrapper) => Promise<{ rows?: Record<string, unknown>[] } | unknown>;
};

function firstRow(result: unknown): Record<string, unknown> | undefined {
  if (!result || typeof result !== "object" || !("rows" in result)) return undefined;
  const rows = (result as { rows?: unknown }).rows;
  if (!Array.isArray(rows)) return undefined;
  return rows[0] as Record<string, unknown> | undefined;
}

export function deviceFailureKey(deviceSessionId: string): string {
  return `dev:${deviceSessionId}`;
}

// Real and unknown identifiers share this shape. The key does not say whether
// an account exists. Authentication still resolves email and username to one user.
export function signInFailureKey(kind: "username" | "email", normalized: string): string {
  return kind === "username" ? `name:${normalized}` : `mail:${normalized}`;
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

let chargePrune: ((db: SqlDb) => Promise<void>) | undefined;
let beforeChargeLock: (() => Promise<void>) | undefined;
let limiterClock: (() => Date) | undefined;

// Tests hook prune, pause before a charge, or freeze the clock.
// Production leaves these unset. Config cannot set them.
export function setChargePrune(next: ((db: SqlDb) => Promise<void>) | undefined): void {
  chargePrune = next;
}

export function setBeforeChargeLock(next: (() => Promise<void>) | undefined): void {
  beforeChargeLock = next;
}

export function setLimiterClock(next: (() => Date) | undefined): void {
  limiterClock = next;
}

function limiterNow() {
  if (!limiterClock) return sql`now()`;
  return sql`${limiterClock().toISOString()}::timestamptz`;
}

export async function pruneExpiredFailures(db: SqlDb): Promise<void> {
  // The hook runs here so a prune that moves back under the device lock
  // holds these row locks in that same transaction.
  if (chargePrune) await chargePrune(db);
  await db.execute(sql`
    with doomed as (
      select key from auth_failure
      where next_allowed_at < ${limiterNow()} - make_interval(secs => ${FAILURE_PRUNE_AFTER_SECONDS})
      order by next_allowed_at, key
      limit ${FAILURE_PRUNE_BATCH}
      for update skip locked
    )
    delete from auth_failure
    where key in (select key from doomed)
  `);
}

// One statement. A row already inside its wait is left unchanged and comes
// back as ok: false, so the caller does not hash. A crash after ok: true
// keeps the failure. The prior values let a non-failure put the row back.
export async function chargeFailure(
  db: SqlDb,
  key: string,
  opts?: { prune?: boolean },
): Promise<FailureCharge> {
  if (opts?.prune !== false) await pruneExpiredFailures(db);
  if (beforeChargeLock) await beforeChargeLock();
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
        ${limiterNow()} + make_interval(secs => least(
          ${BACKOFF_CAP_SECONDS},
          power(2, least(coalesce(previous.failures, 0), 10))::int
        ))
      from (select 1) as one
      left join previous on true
      where previous.failures is null or previous.next_allowed_at <= ${limiterNow()}
      on conflict (key) do update set
        failures = auth_failure.failures + 1,
        next_allowed_at = ${limiterNow()} + make_interval(secs => least(
          ${BACKOFF_CAP_SECONDS},
          power(2, least(auth_failure.failures, 10))::int
        ))
      where auth_failure.next_allowed_at <= ${limiterNow()}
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
