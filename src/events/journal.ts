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
  if (actor.kind === "user") return { actorKind: "user", actorId: actor.userId, onBehalfOfUserId: null };
  if (actor.kind === "apikey")
    return { actorKind: "apikey", actorId: actor.apiKeyId, onBehalfOfUserId: actor.userId };
  return { actorKind: "agent", actorId: actor.clientId, onBehalfOfUserId: actor.userId };
}

export async function writeEvent(tx: Db, e: NewEvent): Promise<EventRow> {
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
