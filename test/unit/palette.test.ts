import { describe, expect, it } from "vitest";
import {
  contrast,
  distance,
  luminance,
  type Mode,
  PALETTE_COLORS,
  paletteOf,
  type Shades,
  STATUS,
  schemesFor,
  TABLET_COLORS,
  TABLET_STATUS,
  type TabletShades,
  toHex,
  toLch,
} from "../../src/email/palette.js";

// The pairs the office app refuses a theme for (olliefms-app src/theme/theme.ts),
// and those the palette adds.
const PAIRS: [keyof Shades, keyof Shades, number][] = [
  ["text", "background", 4.5],
  ["text", "surface", 4.5],
  ["text", "sunken", 4.5],
  ["text", "accentSoft", 4.5],
  ["textMuted", "background", 4.5],
  ["textMuted", "surface", 4.5],
  ["textMuted", "sunken", 4.5],
  ["link", "background", 4.5],
  ["link", "surface", 4.5],
  ["link", "accentSoft", 4.5],
  ["link", "sunken", 4.5],
  ["navField", "nav", 1.15],
  ["onAccent", "accent", 4.5],
  ["onButton", "button", 4.5],
  ["onNavMuted", "navField", 4.5],
  ["button", "surface", 1.15],
  ["button", "background", 1.15],
  ["onNav", "nav", 4.5],
  ["onNav", "navField", 4.5],
  ["onNavMuted", "nav", 4.5],
  ["onNavActive", "navActive", 4.5],
  ["control", "surface", 3],
  ["control", "background", 3],
  ["control", "sunken", 3],
  ["accent", "surface", 3],
  ["accent", "background", 3],
  ["accent", "sunken", 3],
];
// What the truck tablet asked for, to be read at arm's length in sun and at night.
const TABLET_PAIRS: [keyof TabletShades, keyof TabletShades, number][] = [
  ["text", "background", 12],
  ["text", "surface", 12],
  ["textMuted", "background", 6],
  ["textMuted", "surface", 6],
  ["border", "background", 1.5],
  ["border", "surface", 1.5],
  ["control", "background", 3],
  ["control", "surface", 3],
  ["button", "background", 1.25],
  ["button", "surface", 1.25],
  ["onButton", "button", 4.5],
  ["accent", "background", 3],
  ["accent", "surface", 3],
  ["onAccent", "accent", 4.5],
  ["onNav", "nav", 7],
  ["onNavMuted", "nav", 4.5],
  ["navActive", "nav", 3],
  ["onNavActive", "navActive", 7],
];
// The most and least light its grounds may give.
const TABLET_LIGHT: Record<Mode, [keyof TabletShades, number, number][]> = {
  light: [
    ["background", 0.9, 1],
    ["surface", 0.75, 1],
    ["nav", 0, 0.05],
  ],
  dark: [
    ["background", 0, 0.01],
    ["surface", 0, 0.025],
    ["nav", 0, 0.025],
  ],
};
const MODES = ["light", "dark"] as const;

function faults(main: string, menu: string | null): string[] {
  const palette = paletteOf(main, menu);
  const found: string[] = [];
  for (const mode of MODES) {
    const p = palette[mode];
    const s = STATUS[mode];
    const need = (what: string, a: string, b: string, ratio: number) => {
      if (contrast(a, b) < ratio)
        found.push(`${main} ${menu} ${mode} ${what} ${contrast(a, b).toFixed(2)} < ${ratio}`);
    };
    for (const name of PALETTE_COLORS)
      if (!/^#[0-9a-f]{6}$/.test(p[name])) found.push(`${main} ${mode} ${name} ${p[name]}`);
    for (const [front, back, ratio] of PAIRS) need(`${front} on ${back}`, p[front], p[back], ratio);
    need("link on warningSoft", p.link, s.warningSoft, 3);
    const t = palette.tablet[mode];
    for (const name of TABLET_COLORS)
      if (!/^#[0-9a-f]{6}$/.test(t[name])) found.push(`${main} tablet ${mode} ${name} ${t[name]}`);
    for (const [front, back, ratio] of TABLET_PAIRS)
      need(`tablet ${front} on ${back}`, t[front], t[back], ratio);
    for (const tone of Object.values(TABLET_STATUS[mode]))
      for (const ground of [t.background, t.surface]) need(`tablet ${tone}`, tone, ground, 6);
    for (const tone of Object.values(TABLET_STATUS.dark)) need(`tablet ${tone} on nav`, tone, t.nav, 4.5);
    for (const [name, least, most] of TABLET_LIGHT[mode]) {
      const lit = luminance(t[name]);
      if (lit < least || lit > most) found.push(`${main} ${menu} tablet ${mode} ${name} gives ${lit}`);
    }
    if (toLch(t.accent).c > 0.03 && distance(t.accent, TABLET_STATUS[mode].warning) < 0.13)
      found.push(`${main} tablet ${mode} accent ${t.accent} looks like a warning`);
    // Status words on the palette's own grounds.
    for (const tone of [s.danger, s.warning, s.success])
      for (const ground of [p.surface, p.background, p.accentSoft]) need(`${tone}`, tone, ground, 4.5);
    // A grey is taken for neither.
    for (const tone of [s.danger, s.warning])
      if (toLch(p.link).c > 0.03 && distance(p.link, tone) < 0.13)
        found.push(`${main} ${menu} ${mode} link ${p.link} looks like ${tone}`);
  }
  return found;
}

const levels = ["00", "33", "66", "99", "cc", "ff"];
const grid = levels.flatMap((r) => levels.flatMap((g) => levels.map((b) => `#${r}${g}${b}`)));

describe("a company's palette", () => {
  it("can be read whatever main color is chosen", () => {
    expect(grid.flatMap((main) => faults(main, null))).toEqual([]);
  });

  it("can be read whatever menu color goes with it", () => {
    const mains = ["#d71920", "#ffc20e", "#1f5fbf", "#0e5a47", "#000000", "#ffffff", "#808080"];
    expect(mains.flatMap((main) => grid.flatMap((menu) => faults(main, menu)))).toEqual([]);
  });

  it("shows the chosen colors themselves where they can be read", () => {
    const { light } = paletteOf("#1f5fbf", "#ffc20e");
    expect(light.accent).toBe("#1f5fbf");
    expect(light.nav).toBe("#ffc20e");
    expect(light.onNav).toBe("#000000");
  });

  it("keeps red words for trouble", () => {
    for (const red of ["#d71920", "#c8102e", "#a02a10"]) {
      const { light } = paletteOf(red);
      expect(light.accent).toBe(red);
      expect(toLch(light.link).c).toBeLessThan(0.04);
      // A second color takes the links over.
      expect(paletteOf(red, "#1f3f8f").light.link).toBe("#1f3f8f");
    }
  });

  it("gives a yellow company quiet links, by day and at night", () => {
    for (const yellow of ["#ffc20e", "#ffe600", "#fff200", "#ffff00"])
      for (const mode of MODES) expect(toLch(paletteOf(yellow)[mode].link).c).toBeLessThan(0.03);
  });

  it("keeps a yellow button yellow, and its marks strong enough to see", () => {
    for (const yellow of ["#ffd400", "#ffdd00"]) expect(paletteOf(yellow).light.button).toBe(yellow);
    const { light } = paletteOf("#ffc20e");
    expect(light.button).toBe("#ffc20e");
    expect(light.onButton).toBe("#000000");
    expect(contrast(light.accent, light.surface)).toBeGreaterThanOrEqual(3);
  });

  it("does not light up the cab at night", () => {
    for (const main of grid) expect(contrast(paletteOf(main).dark.button, "#000000")).toBeLessThan(13);
  });

  it("gives a grey company grey, not a stray hue", () => {
    for (const color of Object.values(paletteOf("#808080").light).concat(
      Object.values(paletteOf("#808080").tablet.dark),
    ))
      expect(toLch(color).c).toBeLessThan(0.002);
  });

  it("turns a color to OKLCH and back unchanged", () => {
    for (const hex of grid) expect(toHex(toLch(hex))).toBe(hex);
  });
});

describe("schemes for a main color", () => {
  it("offers different menus, the plain one first", () => {
    const all = schemesFor("#1f5fbf");
    expect(all.map((s) => s.name)).toEqual(["deep", "same", "charcoal", "blend"]);
    expect(all[0]).toEqual({ name: "deep", mainColor: "#1f5fbf", menuColor: null });
    expect(all[1]?.menuColor).toBe("#1f5fbf");
  });

  it("offers navy to a warm color, and never a muddy brown", () => {
    expect(schemesFor("#d3202f").map((s) => s.name)).toEqual([
      "deep",
      "same",
      "charcoal",
      "navy",
      "contrast",
    ]);
    for (const main of grid)
      for (const { menuColor } of schemesFor(main)) {
        if (menuColor === main) continue;
        const { c, h } = toLch(paletteOf(main, menuColor).light.nav);
        const degrees = ((h * 180) / Math.PI + 360) % 360;
        expect(c > 0.03 && degrees > 42 && degrees < 118).toBe(false);
      }
  });

  it("leaves out turned hues for a grey, and menus that look the same", () => {
    expect(schemesFor("#808080").map((s) => s.name)).toEqual(["deep", "same", "charcoal", "navy"]);
    expect(schemesFor("#000000").map((s) => s.name)).toEqual(["deep", "charcoal", "navy"]);
  });
});
