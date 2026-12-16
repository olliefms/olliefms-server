import { sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { LIMITS, type LimitClass, type Limiter, refusalFor, type Taken } from "./limiter.js";

// The per-network limiter with its buckets in Postgres (RATE_LIMIT_STORE=postgres),
// so every instance spends from the same bucket: N instances allow each limit
// once, not N times. Same token buckets as the in-memory limiter
// (src/core/http/limiter.ts), on the database clock, one statement per
// request. rate_limit_bucket is an instance table (its keys start with the
// tenant) and UNLOGGED: a database crash empties it, which only ever helps
// the clients it held back.
//
// A bucket that would be full again is no different from none, so each row
// expires when it would be; every PRUNE_EVERY takes, a process deletes up to a
// thousand expired rows.

const PRUNE_EVERY = 500;

function rates(limitClass: LimitClass) {
  const { tokens, windowMs, burst } = LIMITS[limitClass];
  // Tokens per millisecond, and how long an empty bucket takes to fill.
  return { perMs: tokens / windowMs, burst, fullMs: Math.ceil((burst * windowMs) / tokens) };
}

export class PostgresRateLimiter implements Limiter {
  private takes = 0;

  constructor(
    private readonly db: Db,
    private readonly onError: (err: unknown) => void = (err) =>
      console.warn("rate limit: pruning rate_limit_bucket failed", err),
  ) {}

  async take(limitClass: LimitClass, key: string | null): Promise<Taken> {
    const id = `${limitClass} ${key ?? ""}`;
    const { perMs, burst, fullMs } = rates(limitClass);
    // The row lock (FOR UPDATE) serialises concurrent takes of one bucket; the
    // first ever take of a bucket by two requests at once may let both pass.
    const { rows } = await this.db.execute<{ level: number }>(sql`
      with prior as (
        select tokens, at from rate_limit_bucket where id = ${id} for update
      ), level as (
        select coalesce(
          (select least(${burst}::float8,
             tokens + greatest(0, extract(epoch from clock_timestamp() - at) * 1000) * ${perMs}::float8)
           from prior),
          ${burst}::float8) as v
      )
      insert into rate_limit_bucket as b (id, tokens, at, expires_at)
      select ${id}, case when v >= 1 then v - 1 else v end, clock_timestamp(),
             clock_timestamp() + make_interval(secs => ${fullMs / 1000}::float8)
      from level
      on conflict (id) do update
        set tokens = excluded.tokens, at = excluded.at, expires_at = excluded.expires_at
      returning (select v from level) as level`);
    if (++this.takes % PRUNE_EVERY === 0) void this.prune().catch(this.onError);
    const level = Number(rows[0]?.level ?? burst);
    return level >= 1 ? { ok: true } : refusalFor(limitClass, level);
  }

  async peek(limitClass: LimitClass, key: string | null): Promise<Taken> {
    const id = `${limitClass} ${key ?? ""}`;
    const { perMs, burst } = rates(limitClass);
    const { rows } = await this.db.execute<{ level: number }>(sql`
      select least(${burst}::float8,
        tokens + greatest(0, extract(epoch from clock_timestamp() - at) * 1000) * ${perMs}::float8) as level
      from rate_limit_bucket where id = ${id}`);
    const level = rows[0] ? Number(rows[0].level) : burst;
    return level >= 1 ? { ok: true } : refusalFor(limitClass, level);
  }

  async prune(): Promise<number> {
    const { rows } = await this.db.execute<{ id: string }>(sql`
      delete from rate_limit_bucket where id in (
        select id from rate_limit_bucket where expires_at < clock_timestamp() limit 1000
      ) returning id`);
    return rows.length;
  }
}
