import { sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import type { Principal } from "../auth/principal.js";
import type { Db } from "../db/client.js";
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
    return { actorKind: actor.kind, actorId: null, onBehalfOfUserId: null };
  }
  if (actor.kind === "device")
    return { actorKind: "device", actorId: actor.deviceId, onBehalfOfUserId: null };
  if (actor.kind === "user") return { actorKind: "user", actorId: actor.principalId, onBehalfOfUserId: null };
  // An access token records its audit label: user, or service for client credentials.
  if (actor.kind === "token") {
    return { actorKind: actor.label, actorId: actor.principalId, onBehalfOfUserId: null };
  }
  // The column keeps its name within API major 1. It holds a principal id.
  return { actorKind: "apikey", actorId: actor.apiKeyId, onBehalfOfUserId: actor.principalId };
}

// Event ids are a resume cursor (Last-Event-ID, since, list cursors), so an id
// must never become visible after a higher one. A bigserial is drawn at insert
// and committed whenever its transaction ends, so two writers could otherwise
// commit out of id order and a reader at the higher id would skip the lower one
// forever. This lock is held from the insert to the end of the outer
// transaction, which makes event-writing transactions commit in id order.
// Writers serialize from their first event until commit: write the event last.
export const EVENTS_WRITE_LOCK = 0x6f6c6c6965;

export async function writeEvent(db: Db, e: NewEvent): Promise<EventRow> {
  // The lock must outlive the insert, so it needs a transaction: the caller's,
  // or one of its own when the caller passed the pool.
  if (db instanceof PgTransaction) return lockAndInsert(db, e);
  return db.transaction((tx) => lockAndInsert(tx, e));
}

async function lockAndInsert(tx: Db, e: NewEvent): Promise<EventRow> {
  await tx.execute(sql`select pg_advisory_xact_lock(${EVENTS_WRITE_LOCK}::bigint)`);
  return insertEvent(tx, e);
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
