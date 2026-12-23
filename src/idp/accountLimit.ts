import { type SQLWrapper, sql } from "drizzle-orm";

// After n failed attempts the next one waits min(15 minutes, 2^(n-1) seconds).
// n = 1 waits 1 second. n >= 11 waits 900 seconds.
export const BACKOFF_CAP_SECONDS = 15 * 60;
export const USERNAME_KEY_MAX = 64;
// RFC 5321 maximum mailbox length: the longest email an account takes.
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

// Real and unknown identifiers share this shape. The key does not say whether
// an account exists. The only password path is /idp/sign-in, which takes a
// username: there is no email identifier.
export function signInFailureKey(normalized: string): string {
  return `name:${normalized}`;
}

// A row as one charge left it and as it was before, so the charge can be put
// back. nextAllowedAt is Postgres's text form, microseconds kept: a restore
// matches the row only while it is still exactly what this charge wrote, so it
// never undoes a later attempt's charge.
type RowState = { failures: number; nextAllowedAt: string };
export type FailureCharge =
  | { ok: false }
  | { ok: true; failures: number; nextAllowedAt: string; prior: RowState | null };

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
  // The hook runs here so a test can hold these row locks in the caller's
  // transaction.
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
      on conflict (tenant_id, key) do update set
        failures = auth_failure.failures + 1,
        next_allowed_at = ${limiterNow()} + make_interval(secs => least(
          ${BACKOFF_CAP_SECONDS},
          power(2, least(auth_failure.failures, 10))::int
        ))
      where auth_failure.next_allowed_at <= ${limiterNow()}
      returning failures, next_allowed_at
    )
    select
      charged.failures as failures,
      charged.next_allowed_at::text as next,
      previous.failures as old_failures,
      previous.next_allowed_at::text as old_next
    from charged
    left join previous on true
  `);
  return chargedRow(firstRow(result));
}

// The returning row of a charge: what it wrote and what was there before.
function chargedRow(row: Record<string, unknown> | undefined): FailureCharge {
  const failures = asNumber(row?.failures);
  const next = row?.next;
  if (failures === undefined || typeof next !== "string") return { ok: false };
  const oldFailures = asNumber(row?.old_failures);
  const oldNext = row?.old_next;
  const prior =
    oldFailures !== undefined && typeof oldNext === "string"
      ? { failures: oldFailures, nextAllowedAt: oldNext }
      : null;
  return { ok: true, failures, nextAllowedAt: next, prior };
}

// Puts a charged row back to its state before the charge, but only while it is
// still exactly what the charge wrote: a later charge, a reset or a prune since
// is left alone.
export async function undoCharge(db: SqlDb, key: string, charge: FailureCharge): Promise<void> {
  if (!charge.ok) return;
  const mine = sql`key = ${key} and failures = ${charge.failures}
    and next_allowed_at = ${charge.nextAllowedAt}::timestamptz`;
  if (!charge.prior) {
    await db.execute(sql`delete from auth_failure where ${mine}`);
    return;
  }
  await db.execute(sql`
    update auth_failure
    set failures = ${charge.prior.failures}, next_allowed_at = ${charge.prior.nextAllowedAt}::timestamptz
    where ${mine}
  `);
}

export async function resetFailures(db: SqlDb, key: string): Promise<void> {
  await db.execute(sql`delete from auth_failure where key = ${key}`);
}

// The per-identifier ceiling: with a client network known, an identifier
// admits at most one password attempt per this many seconds, from every
// network together. It only slows: a refused attempt changes nothing, and the
// next one is admitted once the interval has passed.
export const PACE_SECONDS = 2;

// The rows one password attempt is counted in. With a client network, the
// exponential wait is keyed on (identifier, network), so failures from one
// network never delay another, and the pace row is the identifier's ceiling.
// Without one (no usable client address), the identifier alone, as before.
export type SignInKeys = { failure: string; pace: string | null };

export function signInKeys(identifierKey: string, network: string | null): SignInKeys {
  return network === null
    ? { failure: identifierKey, pace: null }
    : { failure: `${identifierKey} net:${network}`, pace: `pace:${identifierKey}` };
}

// Admits one attempt under the ceiling, or returns ok: false with the row
// unchanged. Like a failure charge, it says what it wrote and what was there,
// so an attempt that turns out to be neither a success nor a wrong password
// puts it back.
async function admitPace(db: SqlDb, key: string): Promise<FailureCharge> {
  const result = await db.execute(sql`
    with previous as (
      select failures, next_allowed_at
      from auth_failure
      where key = ${key}
      for update
    ),
    admitted as (
      insert into auth_failure (key, failures, next_allowed_at)
      values (${key}, 1, ${limiterNow()} + make_interval(secs => ${PACE_SECONDS}))
      on conflict (tenant_id, key) do update set
        failures = auth_failure.failures + 1,
        next_allowed_at = ${limiterNow()} + make_interval(secs => ${PACE_SECONDS})
      where auth_failure.next_allowed_at <= ${limiterNow()}
      returning failures, next_allowed_at
    )
    select
      admitted.failures as failures,
      admitted.next_allowed_at::text as next,
      previous.failures as old_failures,
      previous.next_allowed_at::text as old_next
    from admitted
    left join previous on true
  `);
  return chargedRow(firstRow(result));
}

// A refusal says how long until an attempt may be admitted.
export type SignInCharge =
  | { ok: false; waitSeconds: number }
  | { ok: true; keys: SignInKeys; charge: FailureCharge; pace: FailureCharge | null };

// Charges one password attempt before any hash: the failure row first, so an
// attempt its network may not make never touches the identifier's ceiling,
// then the ceiling, which puts the failure row back when it refuses.
// A known network (a password sign-in for this identifier from it within the
// last 90 days) neither checks nor takes the pace; its own failure row still
// applies.
export async function chargeSignIn(db: SqlDb, keys: SignInKeys): Promise<SignInCharge> {
  // Looked at first, so that an attempt that must wait writes nothing: a charge
  // put back a moment later could be read by another attempt as its own wait.
  const waitSeconds = await waitLeft(db, keys);
  if (waitSeconds > 0) return { ok: false, waitSeconds };
  const charge = await chargeFailure(db, keys.failure);
  if (!charge.ok) return { ok: false, waitSeconds: await waitLeft(db, keys) };
  if (keys.pace === null || (await isKnownNetwork(db, keys.failure))) {
    return { ok: true, keys, charge, pace: null };
  }
  const pace = await admitPace(db, keys.pace);
  if (!pace.ok) {
    await undoCharge(db, keys.failure, charge);
    return { ok: false, waitSeconds: await waitLeft(db, keys) };
  }
  return { ok: true, keys, charge, pace };
}

// How long until the rows would admit an attempt; 0 when they would now.
async function waitLeft(db: SqlDb, keys: SignInKeys): Promise<number> {
  const result = await db.execute(sql`
    select extract(epoch from max(next_allowed_at) - ${limiterNow()})::float8 as wait
    from auth_failure
    where key = ${keys.failure}
      or (key = ${keys.pace} and not exists (
        select 1 from auth_known_network
        where key = ${keys.failure}
          and last_sign_in_at > ${limiterNow()} - make_interval(days => ${KNOWN_NETWORK_DAYS})
      ))
  `);
  return Math.max(0, asNumber(firstRow(result)?.wait) ?? 0);
}

// How long an attempt is held for a wait that is about to end, and how often it
// looks again: another attempt on the name may succeed, which ends the wait.
const HOLD_MS = 2_500;
const LOOK_AGAIN_MS = 250;
// Held attempts at once in this process. One more is refused as it stands.
const HELD_MAX = 32;
let held = 0;

// Charges an attempt, holding it for a short wait first. Every attempt is
// charged before its password is looked at, so two devices signing in with one
// name at the same moment meet each other's charge though both are right. A
// held attempt is admitted by the same rows as one that came later by itself,
// so the guess budget is the same. A long wait is refused at once.
export async function admitSignIn(db: SqlDb, keys: SignInKeys): Promise<SignInCharge> {
  const deadline = performance.now() + HOLD_MS;
  let charge = await chargeSignIn(db, keys);
  if (charge.ok || held >= HELD_MAX) return charge;
  held += 1;
  try {
    while (!charge.ok && performance.now() + charge.waitSeconds * 1000 < deadline) {
      const pause = Math.min(Math.max(charge.waitSeconds * 1000, 20), LOOK_AGAIN_MS);
      await new Promise((resolve) => setTimeout(resolve, pause));
      charge = await chargeSignIn(db, keys);
    }
    return charge;
  } finally {
    held -= 1;
  }
}

// Neither a success nor a wrong password, answered with this status (or an
// error, status undefined). With a client network:
//   - a 4xx (a refusal: the library's origin check, a 403 for scopes, any
//     refusal nobody mirrored ahead of the charge) keeps the charge on the
//     attempt's own network row, so a network that keeps sending refused
//     attempts backs off and, once waiting, never touches the pace again;
//   - a 5xx or an error is the server's fault and keeps nothing.
// The pace is put back in every case, so no such attempt delays another
// network after it ends. Without a network (identifier-only keying) the rule
// from before network keys holds: the identifier's row is put back.
export async function undoSignIn(db: SqlDb, charged: SignInCharge, status?: number): Promise<void> {
  if (!charged.ok) return;
  if (charged.pace && charged.keys.pace !== null) await undoCharge(db, charged.keys.pace, charged.pace);
  const refusal = status !== undefined && status >= 400 && status < 500;
  if (charged.keys.pace !== null && refusal) return;
  await undoCharge(db, charged.keys.failure, charged.charge);
}

// The status an error thrown after a charge answers with, when it says.
function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

// Runs what follows a charge. A wrong password is the caller's to keep (it
// returns normally, or throws one of keep's errors); anything else that throws
// is settled by undoSignIn with the status it carries, if any.
export async function afterCharge<T>(
  db: SqlDb,
  charged: SignInCharge,
  work: () => Promise<T>,
  keep: (error: unknown) => boolean = () => false,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!keep(error)) await undoSignIn(db, charged, statusOf(error));
    throw error;
  }
}

// A correct password: the failure row this attempt was counted in is deleted,
// and so is the identifier's pace row. The pace slows guessing; a guesser never
// succeeds, so lifting it on a success only spares the account's owner.
// With a client network, that network becomes known for the identifier (for
// the user who signed in), or stays known for another 90 days.
export async function resetSignIn(db: SqlDb, charged: SignInCharge, userId: string): Promise<void> {
  if (!charged.ok) return;
  await resetFailures(db, charged.keys.failure);
  if (charged.keys.pace === null) return;
  await resetFailures(db, charged.keys.pace);
  await rememberNetwork(db, charged.keys.failure, userId);
}

// How long a password sign-in keeps its network known.
export const KNOWN_NETWORK_DAYS = 90;

async function isKnownNetwork(db: SqlDb, key: string): Promise<boolean> {
  const result = await db.execute(sql`
    select 1 as known from auth_known_network
    where key = ${key}
      and last_sign_in_at > ${limiterNow()} - make_interval(days => ${KNOWN_NETWORK_DAYS})
  `);
  return firstRow(result) !== undefined;
}

// Writes or refreshes the row, then prunes at most a batch of rows past the
// 90 days (skipping any another request holds), oldest first.
async function rememberNetwork(db: SqlDb, key: string, userId: string): Promise<void> {
  await db.execute(sql`
    insert into auth_known_network (key, user_id, last_sign_in_at)
    values (${key}, ${userId}, ${limiterNow()})
    on conflict (tenant_id, key) do update set user_id = excluded.user_id, last_sign_in_at = excluded.last_sign_in_at
  `);
  await db.execute(sql`
    with doomed as (
      select key from auth_known_network
      where last_sign_in_at <= ${limiterNow()} - make_interval(days => ${KNOWN_NETWORK_DAYS})
      order by last_sign_in_at, key
      limit ${FAILURE_PRUNE_BATCH}
      for update skip locked
    )
    delete from auth_known_network where key in (select key from doomed)
  `);
}

// Every row an identifier is counted in, on every network: the break-glass
// `olliefms user unlock`. Returns how many rows went.
export async function clearIdentifier(db: SqlDb, identifierKey: string): Promise<number> {
  const result = await db.execute(sql`
    delete from auth_failure
    where key = ${identifierKey}
      or key = ${`pace:${identifierKey}`}
      or starts_with(key, ${`${identifierKey} net:`})
    returning key
  `);
  if (!result || typeof result !== "object" || !("rows" in result)) return 0;
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? rows.length : 0;
}
