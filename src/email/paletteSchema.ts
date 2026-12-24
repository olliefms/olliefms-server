import { z } from "@hono/zod-openapi";
import { PALETTE_COLORS, SCHEMES, type Shades, TABLET_COLORS, type TabletShades } from "./palette.js";

// A company's palette as the API gives it.

const color = z.string();
const ShadesOut = z
  .object(
    Object.fromEntries(PALETTE_COLORS.map((name) => [name, color])) as Record<keyof Shades, typeof color>,
  )
  .openapi("BrandShades", {
    description:
      "#rrggbb each, named as the office app's themes name them. button: main buttons, with onButton on them, as " +
      "near the company's own color as can be; accent: marks with no words of their own, such as a tick or the line " +
      "beside what is chosen; " +
      "nav: the menu and the bars at the top. Status colors (late, at risk, on time) are never part of it",
  });

const TabletShadesOut = z
  .object(
    Object.fromEntries(TABLET_COLORS.map((name) => [name, color])) as Record<
      keyof TabletShades,
      typeof color
    >,
  )
  .openapi("BrandTabletShades", {
    description:
      "The truck tablet's, for reading at arm's length in full sun and at night: stronger contrast, and a dark menu " +
      "(nav) by day too. Named as in BrandShades",
  });

export const BrandPalette = z
  .object({
    light: ShadesOut,
    dark: ShadesOut,
    tablet: z.object({ light: TabletShadesOut, dark: TabletShadesOut }),
  })
  .openapi("BrandPalette", {
    description:
      "Every color an app needs, worked out by the server from mainColor and menuColor so that text can be read",
  });

// Not .nullable(), which would make the shared schema itself so.
export const paletteField = z.union([BrandPalette, z.null()]).openapi({
  description: "What to paint the company's apps with; null, with no mainColor: the app's own colors",
});

export const menuColorField = z.string().nullable().openapi({
  description: "#rrggbb, as the company chose it; null: a deep shade of mainColor",
  example: "#1d2f66",
});

export const BrandPalettes = z
  .object({
    palette: BrandPalette,
    schemes: z.array(
      z.object({
        name: z.enum(SCHEMES).openapi({
          description:
            "The menu: deep, a deep shade of the main color; same, the main color itself; charcoal; navy, for a grey or a main " +
            "color from red to yellow; blend and contrast, a deep shade of a hue near it or across from it",
        }),
        mainColor: z.string(),
        menuColor: z.string().nullable(),
        palette: BrandPalette,
      }),
    ),
  })
  .openapi("BrandPalettes");
