import { sql } from "drizzle-orm";
import { check, index, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";

// What a link an agent handed out stands for, kept for the MCP server so that
// any of its copies can open it (src/agentLinks/). Sealed with a key that is
// only in the link: neither this row nor a copy of the database opens it.
export const agentLink = pgTable(
  "agent_link",
  {
    tenantId: tenantId(),
    name: text("name").notNull(),
    sealed: text("sealed").notNull(),
    principalId: uuid("principal_id")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    // The tenant last: lookups go by the name, and row-level security's check is
    // no use to an index.
    primaryKey({ columns: [t.name, t.tenantId] }),
    index("agent_link_principal").on(t.principalId, t.createdAt),
    index("agent_link_expires").on(t.expiresAt),
    check("agent_link_lifetime", sql`${t.expiresAt} <= ${t.createdAt} + interval '16 minutes'`),
  ],
);
