import { bigserial, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { TENANT_COLUMN } from "./tenant.js";

export const events = pgTable(
  "events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    type: text("type").notNull(),
    entityKind: text("entity_kind").notNull(),
    entityId: text("entity_id").notNull(),
    secondaryKind: text("secondary_kind"),
    secondaryId: text("secondary_id"),
    // system, anonymous, device, user or service. apikey is a legacy value: rows
    // written before API keys were removed keep it, with the key's id in actor_id
    // and a principal id in on_behalf_of_user_id. Nothing writes it now.
    actorKind: text("actor_kind").notNull(),
    actorId: text("actor_id"),
    onBehalfOfUserId: uuid("on_behalf_of_user_id"),
    // The OAuth client whose access token acted: which program, where actor_id is
    // whom it acted for. Null without one (a device, the system) and on rows
    // from before migration 0084. Not a foreign key: a client may be removed.
    clientId: text("client_id"),
    severity: text("severity").notNull().default("info"),
    payload: jsonb("payload").notNull().default({}),
  },
  (t) => [
    // One company's export, on a server with many (src/export/records.ts).
    index("events_tenant_idx").on(TENANT_COLUMN, t.id),
    index("events_entity_idx").on(t.entityKind, t.entityId, t.id),
    // A stream or list filtered by entityId alone (no entityKind) reads its
    // page and a no-cursor stream's start id from this.
    index("events_entity_id_idx").on(t.entityId, t.id),
  ],
);
