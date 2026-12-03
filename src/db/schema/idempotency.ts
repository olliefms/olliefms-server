import { integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

// What the caller that ran the action could see: its effective scopes and the
// record it is linked to: a driver profile, or a device's truck. truckId is
// absent from rows written before devices could act, which is no truck.
export type PrincipalFingerprint = {
  scopes: string[];
  driverProfileId: string | null;
  truckId?: string | null;
};

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    key: text("key").notNull(),
    principalId: text("principal_id").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    status: integer("status").notNull(),
    body: jsonb("body").notNull(),
    // NULL on rows written before it was recorded. Those are never replayed.
    principalFingerprint: jsonb("principal_fingerprint").$type<PrincipalFingerprint>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.key, t.principalId] })],
);
