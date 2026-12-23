import { PgTransaction } from "drizzle-orm/pg-core";
import { clientIdOf, type Principal } from "../core/auth/principal.js";
import type { Db, Tx } from "../db/client.js";
import { beforeCommit } from "../db/commit.js";
import { lockForTenant } from "../db/locks.js";
import { events } from "../db/schema/index.js";

export type EventRow = typeof events.$inferSelect;

export type NewEvent = {
  type: string;
  entityKind: string;
  entityId: string;
  secondaryKind?: string;
  secondaryId?: string;
  actor: Principal | { kind: "system" };
  severity?: "info" | "warning" | "error";
  payload?: Record<string, unknown>;
};

function actorColumns(actor: NewEvent["actor"]) {
  if (actor.kind === "system" || actor.kind === "anonymous") {
    return { actorKind: actor.kind, actorId: null, onBehalfOfUserId: null, clientId: null };
  }
  // A device records its principal, whose id is the device id. Who sat in the
  // truck is the domain row's to record, with the first route that takes a
  // device's action.
  if (actor.kind === "device")
    return { actorKind: "device", actorId: actor.principalId, onBehalfOfUserId: null, clientId: null };
  // An access token records its audit label: user, or service for client
  // credentials; and the client it was issued to, so that what an agent did for
  // a person can be told from what they did in the app.
  return {
    actorKind: actor.label,
    actorId: actor.principalId,
    onBehalfOfUserId: null,
    clientId: clientIdOf(actor),
  };
}

// Event ids are a resume cursor (Last-Event-ID, since, list cursors), so an id
// must never become visible after a higher one. A bigserial is drawn at insert
// and committed whenever its transaction ends, so two writers could otherwise
// commit out of id order and a reader at the higher id would skip the lower one
// forever. This lock is held from the insert to the end of the transaction,
// which makes event-writing transactions commit in id order. Notifications,
// whose ids are their stream's cursor, take the same lock (src/notifications/create.ts).
//
// The lock is taken only at commit (writeInIdOrder): an event or notification
// written inside a transaction is queued and inserted after the transaction's
// own work, just before COMMIT. Writers therefore serialize only over those
// inserts and the commit, and a writer holding the lock never waits on a row
// another writer holds, so the lock cannot deadlock (#19).
export const EVENTS_WRITE_LOCK = 0x6f6c6c6965;

const takeLock = (tx: Db) => lockForTenant(tx, EVENTS_WRITE_LOCK);

type OrderedInsert = (tx: Tx) => Promise<unknown>;

const queued = new WeakMap<object, OrderedInsert[]>();

// Queues an insert into a table whose ids are a cursor (events, notification),
// to run at the end of tx under EVENTS_WRITE_LOCK, in the order queued. tx must
// come from db.transaction on a createDb database (src/db/commit.ts).
export function writeInIdOrder(tx: Tx, insert: OrderedInsert): void {
  let list = queued.get(tx);
  if (!list) {
    const mine: OrderedInsert[] = [];
    beforeCommit(tx, async () => {
      queued.delete(tx);
      await takeLock(tx);
      for (const run of mine) await run(tx);
    });
    queued.set(tx, mine);
    list = mine;
  }
  list.push(insert);
}

// The id of the event a transaction inserted last, for an insert queued after
// it (a raised notification names the event that caused it,
// src/notifications/raise.ts). Set only while the queued inserts run at commit.
const lastEvent = new WeakMap<object, number>();
export const lastEventIdOf = (tx: Tx): number | null => lastEvent.get(tx) ?? null;

// In a transaction, the event is queued and written at its commit, so nothing
// is returned: the row does not exist yet, and a rollback leaves none. Given
// the pool, it is written at once in a transaction of its own and returned.
export function writeEvent(tx: Tx, e: NewEvent): void;
export function writeEvent(db: Db, e: NewEvent): Promise<EventRow>;
export function writeEvent(db: Db | Tx, e: NewEvent): void | Promise<EventRow> {
  if (db instanceof PgTransaction) {
    writeInIdOrder(db as Tx, async (tx) => {
      const row = await insertEvent(tx, e);
      lastEvent.set(db, row.id);
      return row;
    });
    return;
  }
  return db.transaction(async (tx) => {
    await takeLock(tx);
    return insertEvent(tx, e);
  });
}

async function insertEvent(tx: Db, e: NewEvent): Promise<EventRow> {
  const rows = await tx
    .insert(events)
    .values({
      type: e.type,
      entityKind: e.entityKind,
      entityId: e.entityId,
      secondaryKind: e.secondaryKind ?? null,
      secondaryId: e.secondaryId ?? null,
      severity: e.severity ?? "info",
      payload: e.payload ?? {},
      ...actorColumns(e.actor),
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("writeEvent: insert returned no row");
  return row;
}
