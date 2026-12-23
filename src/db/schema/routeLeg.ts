import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import type { Pace } from "../../routing/pace.js";
import { tenantId } from "./tenant.js";

// How a truck drives from one place to another and how far it is, as the routing service
// answered (src/routing/). Kept by where the two places are, rounded to five
// decimals (about a metre), so a facility that moves asks again by itself and
// trips over the same road share one answer. A cache: deleting rows only has
// them asked for again. src/routing/store.ts is the code that writes it.
export const routeLeg = pgTable(
  "route_leg",
  {
    tenantId: tenantId(),
    fromLat: doublePrecision("from_lat").notNull(),
    fromLng: doublePrecision("from_lng").notNull(),
    toLat: doublePrecision("to_lat").notNull(),
    toLng: doublePrecision("to_lng").notNull(),
    // Routed as a truck carrying placarded hazardous materials.
    hazmat: boolean("hazmat").notNull(),
    // Null: the service answered that no truck route joins the two.
    miles: numeric("miles", { precision: 8, scale: 2 }),
    // The way there, as an encoded polyline of five decimals, thinned for a map
    // (src/routing/line.ts). Null with null miles, and on an answer kept from
    // before migration 0082.
    line: text("line"),
    // How long it takes by the miles left (src/routing/pace.ts). Empty when the
    // service gave no time; null with null miles, and on an answer that was not
    // asked for one (before migration 0096), which is asked for again.
    pace: jsonb("pace").$type<Pace>(),
    // Which service answered (src/routing/router.ts). An answer of another
    // service than the server's, or of none named (before 0082), is asked for
    // again and used until then.
    provider: text("provider"),
    answeredAt: timestamp("answered_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The tenant last: lookups go by the places, and row-level security's check
    // is no use to an index.
    primaryKey({ columns: [t.fromLat, t.fromLng, t.toLat, t.toLng, t.hazmat, t.tenantId] }),
    check("route_leg_miles_range", sql`${t.miles} >= 0`),
  ],
);
