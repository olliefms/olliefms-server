import { bigserial, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { principal } from "./principal.js";

// One notification for one recipient. The write that causes it creates it in
// its own transaction (src/notifications/create.ts), and the notifications
// stream delivers it. id is the stream's cursor, so ids commit in order.
// type is free text: which events notify whom is not defined here, so there is
// no catalog, enum or CHECK on it. A recipient is a principal, never a user.
export const notification = pgTable(
  "notification",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    recipientPrincipalId: uuid("recipient_principal_id")
      .notNull()
      .references(() => principal.id),
    type: text("type").notNull(),
    entityKind: text("entity_kind"),
    entityId: text("entity_id"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Null until the recipient marks it read. Unread to read is the only change.
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [index("notification_recipient_idx").on(t.recipientPrincipalId, t.id)],
);
