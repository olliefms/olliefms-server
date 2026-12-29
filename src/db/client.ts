import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { tenantScope } from "../tenancy/context.js";
import { withCommitHooks } from "./commit.js";
import * as schema from "./schema/index.js";
import { queryTimeLimit } from "./timeLimit.js";

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// What a connection is set to: app.tenant_id and app.tenant_scope, which the
// row-level security policies of migration 0046 read, and how long a query may
// run (./timeLimit.ts), null for the database's own setting.
type Wanted = { tenant: string; scope: "" | "all"; limit: string | null };

// A connection asked for outside any tenant, with no fallback tenant set
// (src/tenancy/context.ts), sees no rows and can insert none.
function wanted(): Wanted {
  const s = tenantScope();
  const ms = queryTimeLimit();
  const limit = ms === undefined ? null : `${ms}ms`;
  if (s?.kind === "system") return { tenant: "", scope: "all", limit };
  if (s?.kind === "tenant") return { tenant: s.tenantId, scope: "", limit };
  return { tenant: "", scope: "", limit };
}

const SET_TENANT = "select set_config('app.tenant_id', $1, false), set_config('app.tenant_scope', $2, false)";
// Null puts back what the server, the role or DATABASE_URL sets.
const SET_LIMIT = `${SET_TENANT}, set_config('statement_timeout', $3, false)`;

// What each pooled connection was last set to, so a connection handed out to
// the same tenant again needs no extra round trip.
const applied = new WeakMap<pg.PoolClient, { key: string; limit: string | null }>();

async function apply(client: pg.PoolClient, want: Wanted): Promise<void> {
  const key = `${want.tenant}|${want.scope}`;
  const had = applied.get(client);
  const { limit } = want;
  const sameLimit = limit === (had?.limit ?? null);
  if (had?.key === key && sameLimit) return;
  applied.delete(client);
  if (sameLimit) await client.query(SET_TENANT, [want.tenant, want.scope]);
  else await client.query(SET_LIMIT, [want.tenant, want.scope, limit]);
  applied.set(client, { key, limit });
}

// Every connection the pool hands out is first set to the tenant of the code
// that asked for it, read when it asks (a connection that frees up later for a
// waiting caller is set for that caller, not for whoever released it). The
// settings are session-level and set on every checkout that needs a change, so
// a connection never carries the previous holder's tenant. A connection is
// checked out idle, never inside a transaction, so the setting always commits.
export function tenantAwarePool(pool: pg.Pool): pg.Pool {
  const connect = pool.connect.bind(pool);
  const tenantConnect = async (...args: unknown[]): Promise<pg.PoolClient> => {
    if (args.length) throw new Error("the tenant-aware pool takes no connect callback");
    const want = wanted();
    const client = await connect();
    try {
      await apply(client, want);
    } catch (err) {
      client.release(err instanceof Error ? err : true);
      throw err;
    }
    return client;
  };
  pool.connect = tenantConnect as typeof pool.connect;
  // pg-pool's own query would ask for a connection through a callback, which
  // can run in the async context of whoever released it.
  pool.query = (async (...args: unknown[]) => {
    if (typeof args[args.length - 1] === "function")
      throw new Error("the tenant-aware pool takes no query callback");
    const client = await tenantConnect();
    try {
      const result = await (client.query as (...a: unknown[]) => Promise<unknown>)(...args);
      client.release();
      return result;
    } catch (err) {
      // As pg-pool does: a connection whose query failed is not reused.
      client.release(err instanceof Error ? err : true);
      throw err;
    }
  }) as typeof pool.query;
  return pool;
}

// A dropped connection (a database restart or failover) fails the query that is
// using it, and that caller deals with it. The connection also emits an error
// event, on the client while it is checked out and on the pool while it is idle,
// and one nobody listens for ends the process.
export function surviveDrops(pool: pg.Pool, onDrop: (err: Error) => void = () => {}): void {
  pool.on("error", onDrop);
  pool.on("connect", (client) => client.on("error", onDrop));
}

export function createDb(url: string, options: pg.PoolConfig = {}) {
  const pool = tenantAwarePool(new pg.Pool({ connectionString: url, max: 10, ...options }));
  const db = withCommitHooks(drizzle(pool, { schema }));
  return { db, pool };
}
