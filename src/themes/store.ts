import { eq, notInArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { tenantTheme, tenantThemeFile } from "../db/schema/index.js";
import { shownCache } from "../shownCache.js";
import type { ThemeFile, ThemeMediaType, ThemeShown } from "./check.js";

// The company's theme and its files. Written only here, whole: a theme is
// replaced or removed, never changed in part.

export type StoredTheme = { theme: ThemeShown; updatedAt: Date };

export async function getTheme(db: Pick<Db, "select">): Promise<StoredTheme | null> {
  const [row] = await db
    .select({ theme: tenantTheme.theme, updatedAt: tenantTheme.updatedAt })
    .from(tenantTheme);
  return row ?? null;
}

// For the page before sign-in, which anyone may load.
const shown = shownCache<ThemeShown | null, Pick<Db, "select">>(
  async (db) => (await getTheme(db))?.theme ?? null,
);
export const shownTheme = shown.get;

export async function setTheme(
  tx: Pick<Db, "insert" | "delete">,
  theme: ThemeShown,
  files: readonly ThemeFile[],
): Promise<void> {
  const updatedAt = new Date();
  // First, so that two at once are saved one after the other, files and all.
  await tx
    .insert(tenantTheme)
    .values({ theme, updatedAt })
    .onConflictDoUpdate({ target: tenantTheme.tenantId, set: { theme, updatedAt } });
  const keep = files.map((f) => f.sha256);
  await tx.delete(tenantThemeFile).where(keep.length ? notInArray(tenantThemeFile.sha256, keep) : undefined);
  if (files.length)
    await tx
      .insert(tenantThemeFile)
      .values([...files])
      .onConflictDoNothing();
  shown.forget();
}

export async function clearTheme(tx: Pick<Db, "delete">): Promise<boolean> {
  const rows = await tx.delete(tenantTheme).returning({ at: tenantTheme.updatedAt });
  await tx.delete(tenantThemeFile);
  shown.forget();
  return rows.length > 0;
}

export async function themeFile(
  db: Pick<Db, "select">,
  sha256: string,
): Promise<{ bytes: Buffer; mediaType: ThemeMediaType } | null> {
  const [row] = await db
    .select({ bytes: tenantThemeFile.bytes, mediaType: tenantThemeFile.mediaType })
    .from(tenantThemeFile)
    .where(eq(tenantThemeFile.sha256, sha256));
  return row ?? null;
}
