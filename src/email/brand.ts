import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { tenant, tenantBrand } from "../db/schema/index.js";
import { currentTenantId, inDefaultTenant, requireTenantId } from "../tenancy/context.js";
import { type Palette, paletteOf } from "./palette.js";

// A tenant's brand (decision B18): display name, Reply-To and logo, for the
// public tracking page and email. Every page and email is rendered from one
// Brand value. Written only here.

// The default tenant's name as migration 0046 made it.
const UNNAMED = "Default";

export const LOGO_MAX_BYTES = 512 * 1024;
export const LOGO_MAX_PIXELS = 1024;
export type LogoMediaType = "image/png" | "image/jpeg" | "image/webp";

export type Brand = {
  name: string;
  replyTo: string | null;
  mainColor: string | null;
  menuColor: string | null;
  logo: { sha256: string; mediaType: LogoMediaType; width: number; height: number } | null;
};

export type ImageInfo = { mediaType: LogoMediaType; width: number; height: number };

const u16be = (b: Uint8Array, i: number) => ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);
const u16le = (b: Uint8Array, i: number) => (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
const u24le = (b: Uint8Array, i: number) => u16le(b, i) | ((b[i + 2] ?? 0) << 16);
const u32be = (b: Uint8Array, i: number) => u16be(b, i) * 65536 + u16be(b, i + 2);
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

// The type and size of a PNG, JPEG or WebP, read from its bytes; null for
// anything else (SVG included: it can carry script).
export function imageInfo(b: Uint8Array): ImageInfo | null {
  if (
    b.length >= 24 &&
    u32be(b, 0) === 0x89504e47 &&
    u32be(b, 4) === 0x0d0a1a0a &&
    ascii(b, 12, 4) === "IHDR"
  )
    return { mediaType: "image/png", width: u32be(b, 16), height: u32be(b, 20) };
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1] ?? 0;
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      const len = u16be(b, i + 2);
      // Start of frame (baseline, progressive, ...), not DHT/JPG/DAC.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return { mediaType: "image/jpeg", width: u16be(b, i + 7), height: u16be(b, i + 5) };
      if (len < 2) return null;
      i += 2 + len;
    }
    return null;
  }
  if (b.length >= 30 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    const chunk = ascii(b, 12, 4);
    if (chunk === "VP8X")
      return { mediaType: "image/webp", width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
    if (chunk === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a)
      return { mediaType: "image/webp", width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
    if (chunk === "VP8L" && b[20] === 0x2f) {
      const bits = (b[21] ?? 0) | ((b[22] ?? 0) << 8) | ((b[23] ?? 0) << 16) | ((b[24] ?? 0) << 24);
      return { mediaType: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

export class LogoRefused extends Error {}

export function checkLogo(bytes: Uint8Array): ImageInfo {
  if (bytes.length === 0) throw new LogoRefused("the logo is empty");
  if (bytes.length > LOGO_MAX_BYTES) throw new LogoRefused("the logo must be at most 512 KB");
  const info = imageInfo(bytes);
  if (!info) throw new LogoRefused("the logo must be a PNG, JPEG or WebP image");
  if (info.width < 1 || info.height < 1) throw new LogoRefused("the logo has no size");
  if (info.width > LOGO_MAX_PIXELS || info.height > LOGO_MAX_PIXELS)
    throw new LogoRefused(`the logo must be at most ${LOGO_MAX_PIXELS} pixels wide and high`);
  return info;
}

type BrandRow = typeof tenantBrand.$inferSelect;

async function rowOf(db: Pick<Db, "select">) {
  const [row] = await db
    .select({
      displayName: tenantBrand.displayName,
      replyTo: tenantBrand.replyTo,
      mainColor: tenantBrand.mainColor,
      menuColor: tenantBrand.menuColor,
      logoMediaType: tenantBrand.logoMediaType,
      logoSha256: tenantBrand.logoSha256,
      logoWidth: tenantBrand.logoWidth,
      logoHeight: tenantBrand.logoHeight,
      updatedAt: tenantBrand.updatedAt,
    })
    .from(tenantBrand);
  return row;
}

// The brand of the tenant the code runs as: its own values over the tenant's name.
export async function getBrand(db: Pick<Db, "select">): Promise<Brand & { displayName: string | null }> {
  const row = await rowOf(db);
  const [t] = await db.select({ name: tenant.name }).from(tenant).where(eq(tenant.id, requireTenantId()));
  return {
    name: row?.displayName ?? t?.name ?? "OllieFMS",
    displayName: row?.displayName ?? null,
    replyTo: row?.replyTo ?? null,
    mainColor: row?.mainColor ?? null,
    menuColor: row?.menuColor ?? null,
    logo:
      row?.logoSha256 && row.logoMediaType && row.logoWidth && row.logoHeight
        ? {
            sha256: row.logoSha256,
            mediaType: row.logoMediaType,
            width: row.logoWidth,
            height: row.logoHeight,
          }
        : null,
  };
}

// The logo's bytes, when its hash is the one given (a URL names the hash).
export async function logoBytes(
  db: Pick<Db, "select">,
  sha256?: string,
): Promise<{ bytes: Buffer; mediaType: LogoMediaType; sha256: string } | null> {
  const [row] = await db
    .select({ logo: tenantBrand.logo, mediaType: tenantBrand.logoMediaType, sha: tenantBrand.logoSha256 })
    .from(tenantBrand);
  if (!row?.logo || !row.mediaType || !row.sha) return null;
  if (sha256 !== undefined && row.sha !== sha256) return null;
  return { bytes: row.logo, mediaType: row.mediaType, sha256: row.sha };
}

const upsert = (db: Pick<Db, "insert">, set: Partial<BrandRow>) =>
  db
    .insert(tenantBrand)
    .values(set)
    .onConflictDoUpdate({ target: tenantBrand.tenantId, set: { ...set, updatedAt: new Date() } });

// The main color, which nobody else can clear until the transaction ends.
export async function lockMainColor(tx: Pick<Db, "select">): Promise<string | null> {
  const [row] = await tx.select({ mainColor: tenantBrand.mainColor }).from(tenantBrand).for("update");
  return row?.mainColor ?? null;
}

export async function setBrandText(
  db: Pick<Db, "insert">,
  patch: {
    displayName?: string | null | undefined;
    replyTo?: string | null | undefined;
    mainColor?: string | null | undefined;
    menuColor?: string | null | undefined;
  },
): Promise<void> {
  const set: Partial<BrandRow> = {};
  if (patch.displayName !== undefined) set.displayName = patch.displayName;
  if (patch.replyTo !== undefined) set.replyTo = patch.replyTo;
  if (patch.mainColor !== undefined) set.mainColor = patch.mainColor;
  if (patch.menuColor !== undefined) set.menuColor = patch.menuColor;
  // A menu color goes with a main one and never stands alone.
  if (patch.mainColor === null) set.menuColor = null;
  if (Object.keys(set).length) await upsert(db, set);
  forgetShown();
}

export async function setLogo(
  db: Pick<Db, "insert">,
  bytes: Uint8Array,
): Promise<ImageInfo & { sha256: string }> {
  const info = checkLogo(bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await upsert(db, {
    logo: Buffer.from(bytes),
    logoMediaType: info.mediaType,
    logoSha256: sha256,
    logoWidth: info.width,
    logoHeight: info.height,
  });
  forgetShown();
  return { ...info, sha256 };
}

export async function clearLogo(db: Pick<Db, "update">): Promise<boolean> {
  const rows = await db
    .update(tenantBrand)
    .set({ logo: null, logoMediaType: null, logoSha256: null, logoWidth: null, logoHeight: null })
    .where(sql`${tenantBrand.logo} is not null`)
    .returning({ at: tenantBrand.updatedAt });
  forgetShown();
  return rows.length > 0;
}

const EXT: Record<LogoMediaType, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

// Where the logo is served, on the tenant's own host: the hash in the path, so
// it can be cached for ever and a new logo is a new URL.
export const logoPath = (logo: NonNullable<Brand["logo"]>) =>
  `/brand/logo/${logo.sha256}.${EXT[logo.mediaType]}`;

// What anyone may see of the company before signing in, on its own host: the
// sign-in pages (src/idp/company.ts) and GET /v1/brand, for the apps' own
// signed-out pages. Null until it has a name of its own: the default tenant is
// called "Default" until somebody names it, and that name says nothing.
export type PublicBrand = {
  name: string;
  mainColor: string | null;
  menuColor: string | null;
  palette: Palette | null;
  logoUrl: string | null;
};

// Everything the company's colors come to, for every app, page and email. Kept,
// as every tablet's changes are looked at every few seconds.
const PALETTES_MAX = 1_000;
const palettes = new Map<string, Palette>();
export function brandPalette({
  mainColor,
  menuColor,
}: Pick<Brand, "mainColor" | "menuColor">): Palette | null {
  if (!mainColor) return null;
  const key = `${mainColor}${menuColor ?? ""}`;
  let palette = palettes.get(key);
  if (!palette) {
    if (palettes.size >= PALETTES_MAX) palettes.clear();
    palette = paletteOf(mainColor, menuColor);
    palettes.set(key, palette);
  }
  return palette;
}

const shownOf = (brand: Brand): PublicBrand => ({
  name: brand.name,
  mainColor: brand.mainColor,
  menuColor: brand.menuColor,
  palette: brandPalette(brand),
  logoUrl: brand.logo ? logoPath(brand.logo) : null,
});

export async function publicBrand(db: Pick<Db, "select">): Promise<PublicBrand | null> {
  const brand = await getBrand(db);
  if (brand.displayName === null && inDefaultTenant() && brand.name === UNNAMED) return null;
  return shownOf(brand);
}

// The same for pages anyone may load as often as they like: read at most once
// every few seconds for each company, and never waited on for long. A change
// made in this process shows at once, one made in another within SHOWN_FRESH_MS.
export const SHOWN_FRESH_MS = 5_000;
export const SHOWN_WAIT_MS = 1_000;
const SHOWN_MAX = 10_000;

type Shown = {
  brand: PublicBrand | null | undefined;
  until: number;
  loading: Promise<PublicBrand | null> | null;
};
const shownBrands = new Map<string, Shown>();

const forgetShown = () => void shownBrands.delete(requireTenantId());

// What was read last, however old, without asking the database.
export const lastShownBrand = (): PublicBrand | null =>
  shownBrands.get(currentTenantId() ?? "")?.brand ?? null;

// Throws when the brand can't be read in time and never was.
export async function shownBrand(db: Pick<Db, "select">): Promise<PublicBrand | null> {
  const id = requireTenantId();
  let entry = shownBrands.get(id);
  if (entry?.brand !== undefined && Date.now() < entry.until) return entry.brand;
  if (!entry) {
    if (shownBrands.size >= SHOWN_MAX) shownBrands.clear();
    entry = { brand: undefined, until: 0, loading: null };
    shownBrands.set(id, entry);
  }
  const mine = entry;
  mine.loading ??= publicBrand(db)
    .then((brand) => {
      mine.brand = brand;
      mine.until = Date.now() + SHOWN_FRESH_MS;
      return brand;
    })
    .finally(() => {
      mine.loading = null;
    });
  // One that is given up on still ends, perhaps by failing.
  mine.loading.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      mine.loading,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("no answer in time")), SHOWN_WAIT_MS);
      }),
    ]);
  } catch (err) {
    if (mine.brand === undefined) throw err;
    // The one from before, and no more waiting for a while.
    mine.until = Date.now() + SHOWN_FRESH_MS;
    return mine.brand;
  } finally {
    clearTimeout(timer);
  }
}

// What every app shows of the company, to anyone signed in to it. The path is
// on the server the app talks to.
export const brandShown = async (db: Pick<Db, "select">) => shownOf(await getBrand(db));
