import type { Db, Tx } from "./client.js";

// Work a transaction runs as its last statements, after its callback has
// returned and just before COMMIT. A transaction from createDb runs them; a
// callback that throws rolls back and runs none.
//
// The event journal uses this to take its write lock last (src/events/journal.ts):
// a lock taken there is followed only by inserts and the commit, never by a
// wait on a row another writer holds, so it cannot be part of a deadlock and is
// held for as short a time as it can be.
type Hook = () => Promise<void>;

const hooks = new WeakMap<object, Hook[]>();

export function beforeCommit(tx: Tx, hook: Hook): void {
  const list = hooks.get(tx);
  if (!list) {
    throw new Error(
      "beforeCommit needs a transaction opened by db.transaction on a createDb database (not a nested transaction)",
    );
  }
  list.push(hook);
}

// Every transaction this database opens runs its beforeCommit hooks. Nested
// transactions (savepoints) have none of their own: a hook registered there
// could outlive a rolled-back savepoint.
export function withCommitHooks<D extends Db>(db: D): D {
  const begin = db.transaction.bind(db);
  db.transaction = ((run, config) =>
    begin(async (tx) => {
      const list: Hook[] = [];
      hooks.set(tx, list);
      try {
        const result = await run(tx);
        // A hook may add another; it runs after the ones before it.
        for (let i = 0; i < list.length; i++) await list[i]?.();
        return result;
      } finally {
        hooks.delete(tx);
      }
    }, config)) as Db["transaction"];
  return db;
}
