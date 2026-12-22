import { type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { tooManyRequests } from "./problems.js";

// A limit on what one caller records in a while, where each record costs
// others (a notice to the whole office). Refuses the next with 429 once `max`
// were made in the last `seconds`; `made` selects their times, as one column
// `at`, newest or not. One at a time per key, so the count holds; call it
// before the fleet lock, so a flood never holds that.
export async function limitRecent(
  tx: Tx,
  limit: { key: string; what: string; max: number; seconds: number; made: SQL },
): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${limit.key}, 0))`);
  const { rows } = await tx.execute<{ n: number; wait: number | null }>(sql`
    select count(*)::int as n,
      ceil(${limit.seconds} - extract(epoch from clock_timestamp() - min(m.at)))::int as wait
    from (${limit.made}) m
    where m.at > clock_timestamp() - make_interval(secs => ${limit.seconds})`);
  const r = rows[0];
  if (r && Number(r.n) >= limit.max) {
    throw tooManyRequests(
      `At most ${limit.max} ${limit.what} every ${limit.seconds / 60} minutes`,
      Math.max(1, Number(r.wait ?? 1)),
    );
  }
}
