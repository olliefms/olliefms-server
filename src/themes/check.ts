import { createHash } from "node:crypto";
import { imageInfo } from "../email/brand.js";

// A company's own theme (docs/design/company-themes.md): the office app's theme
// format, version 1, less its colors and its web app manifest. A theme is data:
// nothing in it is ever run, or read as markup or a style sheet.

export const THEME_FORMAT = 1;
export const THEME_IMAGE_MAX = 512 * 1024;
export const THEME_IMAGE_MAX_PIXELS = 1024;
export const THEME_FONT_MAX = 300 * 1024;
export const THEME_FONTS_MAX = 4;
export const THEME_TOTAL_MAX = 2 * 1024 * 1024;
// What the largest theme takes as JSON, its files in base64.
export const THEME_BODY_MAX = 3 * 1024 * 1024;
// What a font may say it unpacks to. Browsers check a font themselves before using it.
const FONT_UNPACKED_MAX = 4 * 1024 * 1024;

export type ThemeMediaType = "image/png" | "image/webp" | "font/woff2";
const EXT: Record<ThemeMediaType, string> = {
  "image/png": "png",
  "image/webp": "webp",
  "font/woff2": "woff2",
};

export type ThemeGiven = {
  format: 1;
  name: string;
  publisher?: string | undefined;
  version?: string | undefined;
  brand?:
    | {
        name?: string | undefined;
        logo?: string | undefined;
        logoDark?: string | undefined;
        icon?: string | undefined;
      }
    | undefined;
  font?:
    | {
        family: string;
        files?:
          | { src: string; weight?: string | undefined; style?: "normal" | "italic" | undefined }[]
          | undefined;
      }
    | undefined;
  radius?: number | undefined;
  density?: "comfortable" | "compact" | undefined;
  navigation?: "side" | "top" | undefined;
};

// The same with each file's address on this server in place of its name. This
// is what is stored and shown.
export type ThemeShown = ThemeGiven;
export type ThemeFile = { sha256: string; mediaType: ThemeMediaType; bytes: Buffer };

export class ThemeRefused extends Error {}

export const themePath = (f: Pick<ThemeFile, "sha256" | "mediaType">) =>
  `/brand/theme/${f.sha256}.${EXT[f.mediaType]}`;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
function decoded(name: string, text: string): Buffer {
  const bytes = BASE64.test(text) && text.length % 4 === 0 ? Buffer.from(text, "base64") : null;
  if (!bytes) throw new ThemeRefused(`files: ${name} is not in base64`);
  if (!bytes.length) throw new ThemeRefused(`files: ${name} is empty`);
  return bytes;
}

// A WOFF2 file by its header: one font, not a collection, as long as it says.
export function isWoff2(b: Buffer): boolean {
  if (b.length < 48 || b.toString("latin1", 0, 4) !== "wOF2") return false;
  const flavor = b.readUInt32BE(4);
  const tables = b.readUInt16BE(12);
  return (
    (flavor === 0x00010000 || flavor === 0x4f54544f) &&
    b.readUInt32BE(8) === b.length &&
    tables > 0 &&
    tables <= 64 &&
    b.readUInt32BE(16) <= FONT_UNPACKED_MAX
  );
}

function checked(name: string, kind: "image" | "font", bytes: Buffer): ThemeFile {
  const file = (mediaType: ThemeMediaType): ThemeFile => ({
    sha256: createHash("sha256").update(bytes).digest("hex"),
    mediaType,
    bytes,
  });
  if (kind === "font") {
    if (!isWoff2(bytes)) throw new ThemeRefused(`${name} must be a WOFF2 font`);
    if (bytes.length > THEME_FONT_MAX) throw new ThemeRefused(`${name} must be at most 300 KB`);
    return file("font/woff2");
  }
  const info = imageInfo(bytes);
  if (!info || info.mediaType === "image/jpeg") throw new ThemeRefused(`${name} must be a PNG or WebP image`);
  if (bytes.length > THEME_IMAGE_MAX) throw new ThemeRefused(`${name} must be at most 512 KB`);
  if (info.width < 1 || info.height < 1) throw new ThemeRefused(`${name} has no size`);
  if (info.width > THEME_IMAGE_MAX_PIXELS || info.height > THEME_IMAGE_MAX_PIXELS)
    throw new ThemeRefused(`${name} must be at most ${THEME_IMAGE_MAX_PIXELS} pixels wide and high`);
  return file(info.mediaType);
}

const tidy = (value: string, at: string): string => {
  const text = value.trim();
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(text)) throw new ThemeRefused(`${at} is empty`);
  // Line breaks, half characters, which the database refuses, and marks that turn the direction of the words after them.
  if (/[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(text))
    throw new ThemeRefused(`${at} must not contain control characters`);
  return text;
};

// Checks a theme and its files. What it returns holds only fields read here.
export function checkTheme(
  given: ThemeGiven,
  contents: Record<string, string>,
): { theme: ThemeShown; files: ThemeFile[] } {
  const used = new Map<string, "image" | "font">();
  const bySha = new Map<string, ThemeFile>();
  let total = 0;
  const pathOf = (name: string, at: string, kind: "image" | "font"): string => {
    const content = Object.hasOwn(contents, name) ? contents[name] : undefined;
    if (content === undefined) throw new ThemeRefused(`${at} names ${name}, which is not in files`);
    const before = used.get(name);
    if (before && before !== kind) throw new ThemeRefused(`${at} names ${name}, which is no ${kind}`);
    const file = checked(name, kind, decoded(name, content));
    if (!bySha.has(file.sha256)) {
      total += file.bytes.length;
      if (total > THEME_TOTAL_MAX) throw new ThemeRefused("the theme's files must be at most 2 MB together");
      bySha.set(file.sha256, file);
    }
    used.set(name, kind);
    return themePath(file);
  };

  const theme: ThemeShown = { format: THEME_FORMAT, name: tidy(given.name, "name") };
  if (given.publisher !== undefined) theme.publisher = tidy(given.publisher, "publisher");
  if (given.version !== undefined) theme.version = tidy(given.version, "version");
  const brand: NonNullable<ThemeShown["brand"]> = {};
  if (given.brand?.name !== undefined) brand.name = tidy(given.brand.name, "brand.name");
  for (const key of ["logo", "logoDark", "icon"] as const) {
    const name = given.brand?.[key];
    if (name !== undefined) brand[key] = pathOf(name, `brand.${key}`, "image");
  }
  if (Object.keys(brand).length) theme.brand = brand;
  if (given.font) {
    theme.font = {
      family: tidy(given.font.family, "font.family"),
      files: (given.font.files ?? []).map((f, i) => ({
        src: pathOf(f.src, `font.files[${i}].src`, "font"),
        weight: f.weight ?? "400",
        style: f.style ?? "normal",
      })),
    };
  }
  if (given.radius !== undefined) theme.radius = given.radius;
  if (given.density !== undefined) theme.density = given.density;
  if (given.navigation !== undefined) theme.navigation = given.navigation;

  const spare = Object.keys(contents).find((name) => !used.has(name));
  if (spare !== undefined) throw new ThemeRefused(`files: ${spare.slice(0, 100)} is not used by the theme`);
  return { theme, files: [...bySha.values()] };
}
