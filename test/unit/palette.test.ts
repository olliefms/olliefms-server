import { describe, expect, it } from "vitest";
import {
  contrast,
  distance,
  type Mode,
  PALETTE_COLORS,
  paletteOf,
  type Shades,
  STATUS,
  schemesFor,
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
  ["button", "surface", 1.25],
  ["button", "background", 1.25],
  ["button", "sunken", 1.25],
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
// Grounds that keep their own colors: Cab's cards, by day and by night.
const CAB: Record<Mode, string[]> = { light: ["#ffffff", "#eaf1ee"], dark: ["#101715", "#1d2925"] };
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
    for (const ground of CAB[mode]) need("Cab button", p.button, ground, 1.25);
    // Status words on the palette's own grounds.
    for (const tone of [s.danger, s.warning, s.success])
      for (const ground of [p.surface, p.background, p.accentSoft]) need(`${tone}`, tone, ground, 4.5);
    // A grey is taken for neither.
    for (const tone of [s.danger, s.warning])
      if (toLch(p.link).c > 0.03 && distance(p.link, tone) < 0.1)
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
    const { light } = paletteOf("#ffc20e");
    expect(light.button).toBe("#ffc20e");
    expect(light.onButton).toBe("#000000");
    expect(contrast(light.accent, light.surface)).toBeGreaterThanOrEqual(3);
  });

  it("does not light up the cab at night", () => {
    for (const main of grid) expect(contrast(paletteOf(main).dark.button, "#000000")).toBeLessThan(13);
  });

  it("gives a grey company grey, not a stray hue", () => {
    for (const color of Object.values(paletteOf("#808080").light)) expect(toLch(color).c).toBeLessThan(0.002);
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
    for (const main of ["#ffc20e", "#e8691b", "#1c6fd1", "#ffd400"])
      for (const { menuColor } of schemesFor(main)) {
        if (menuColor === main) continue;
        const { c, h } = toLch(paletteOf(main, menuColor).light.nav);
        const degrees = ((h * 180) / Math.PI + 360) % 360;
        expect(c > 0.03 && degrees > 40 && degrees < 120).toBe(false);
      }
  });

  it("leaves out turned hues for a grey, and menus that look the same", () => {
    expect(schemesFor("#808080").map((s) => s.name)).toEqual(["deep", "same", "charcoal"]);
    expect(schemesFor("#000000").map((s) => s.name)).toEqual(["deep", "charcoal"]);
  });
});
