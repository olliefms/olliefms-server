import { AsyncLocalStorage } from "node:async_hooks";

// How long one query of the code running now may take, in milliseconds.
// Read by the database pool (src/db/client.ts) when a connection is asked for,
// as the tenant is; Postgres then stops a query that runs longer. Unset, a
// query may take as long as the database lets it: writes, exports, imports,
// migrations and jobs.
const storage = new AsyncLocalStorage<number>();

export const queryTimeLimit = (): number | undefined => storage.getStore();

export const withQueryTimeLimit = <T>(ms: number, fn: () => Promise<T>): Promise<T> =>
  storage.run(ms, async () => await fn());

// For work that outlives the request that began it or that others wait for
// too: a list's limit is not theirs.
export const withoutQueryTimeLimit = <T>(fn: () => T): T => storage.exit(fn);
