import { AsyncLocalStorage } from "node:async_hooks";
import { createMiddleware } from "hono/factory";
import { lastShownBrand, type PublicBrand, shownBrand } from "../core/auth/public.js";
import type { Db } from "../db/client.js";

// The company whose pages these are: its own name, logo and main color
// (PATCH /v1/system/brand), over the server's (src/idp/branding.ts). Read
// before a page's handler and kept with its request, as pages are written
// synchronously. A page written before that (a rate limit's refusal) shows what
// was read last.

const shown = new AsyncLocalStorage<PublicBrand | null>();

export const companyShown = (): PublicBrand | null => {
  const own = shown.getStore();
  return own === undefined ? lastShownBrand() : own;
};

export const withCompany = (db: Db) =>
  createMiddleware(async (_c, next) => {
    let brand: PublicBrand | null = null;
    try {
      brand = await shownBrand(db);
    } catch (err) {
      // Signing in doesn't wait on a logo.
      console.error(
        `idp: the company's brand could not be read: ${err instanceof Error ? err.message : err}`,
      );
    }
    await shown.run(brand, next);
  });

function luminance(hex: string): number {
  const channel = (at: number) => {
    const c = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const BLACK = "#000000";

// The words on a company's color: white or black, whichever reads better.
// One of the two always has a contrast of at least 4.5 (WCAG 2.2 AA), which a
// softer black would not.
export const wordsOn = (color: string) =>
  contrast("#ffffff", color) >= contrast(BLACK, color) ? "#ffffff" : BLACK;

// The company's color comes in as a stylesheet of its own (the band is its menu color, if it chose one), since the pages' CSP
// allows no inline style. Its path names the colors, so it is written from the
// path alone and nothing is looked up.
export const COLOR_STYLE_PATH = "/idp/assets/color/:file";
export const colorStylePath = ({ mainColor, menuColor }: Colors) =>
  `/idp/assets/color/${[mainColor, menuColor].flatMap((c) => c?.slice(1) ?? []).join("-")}.css`;
type Colors = { mainColor: string; menuColor: string | null };

export function colorStyle(file: string): string | null {
  const found = /^([0-9a-f]{6})(?:-([0-9a-f]{6}))?\.css$/.exec(file);
  if (!found) return null;
  const color = `#${found[1]}`;
  const band = found[2] ? `#${found[2]}` : color;
  return `:root { --band: ${band}; --accent: ${color}; --on-accent: ${wordsOn(color)}; --edge: var(--control); --focus: var(--text); }\n`;
}
