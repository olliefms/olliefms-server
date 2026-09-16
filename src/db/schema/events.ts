import { bigserial, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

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
    actorKind: text("actor_kind").notNull(),
    actorId: text("actor_id"),
    onBehalfOfUserId: uuid("on_behalf_of_user_id"),
    severity: text("severity").notNull().default("info"),
    payload: jsonb("payload").notNull().default({}),
  },
  (t) => [index("events_entity_idx").on(t.entityKind, t.entityId, t.id)],
);
