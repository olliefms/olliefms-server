import { sql } from "drizzle-orm";
import { check, customType, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import type { ThemeMediaType, ThemeShown } from "../../themes/check.js";
import { tenantId } from "./tenant.js";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

// A company's own theme for its apps (src/themes/, docs/design/company-themes.md):
// data only, checked before it is stored. Its files are named by their content.
export const tenantTheme = pgTable("tenant_theme", {
  tenantId: tenantId().primaryKey(),
  theme: jsonb("theme").$type<ThemeShown>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const tenantThemeFile = pgTable(
  "tenant_theme_file",
  {
    id: uuid("id").primaryKey().$defaultFn(uuidv7),
    tenantId: tenantId(),
    sha256: text("sha256").notNull(),
    mediaType: text("media_type").$type<ThemeMediaType>().notNull(),
    bytes: bytea("bytes").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("tenant_theme_file_sha256").on(t.sha256, t.tenantId),
    check("tenant_theme_file_media_type", sql`${t.mediaType} in ('image/png', 'image/webp', 'font/woff2')`),
    check("tenant_theme_file_size", sql`octet_length(${t.bytes}) between 1 and 524288`),
  ],
);
