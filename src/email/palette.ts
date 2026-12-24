// A company's palette, worked out from the one or two colors it chose
// (docs/design/company-colors.md): every app, page and email shows these, so
// they are worked out here and nowhere else. Pure: the same colors in, the same
// palette out.
//
// Shades are made in OKLCH, where a step in lightness looks the same size in
// every hue, and are then moved until their contrast (WCAG 2.2) is enough.

export type Mode = "light" | "dark";

// The office app's theme colors (olliefms-app docs/themes.md), without the
// status ones: those belong to the apps and never follow a company.
export const PALETTE_COLORS = [
  "background",
  "surface",
  "sunken",
  "text",
  "textMuted",
  "border",
  "control",
  "button",
  "onButton",
  "accent",
  "onAccent",
  "accentSoft",
  "link",
  "nav",
  "onNav",
  "onNavMuted",
  "navField",
  "navActive",
  "onNavActive",
] as const;
export type Shades = Record<(typeof PALETTE_COLORS)[number], string>;

// The truck tablet's (olliefms-cab): read at arm's length, in full sun and at night.
export const TABLET_COLORS = [
  "background",
  "surface",
  "text",
  "textMuted",
  "border",
  "control",
  "button",
  "onButton",
  "accent",
  "onAccent",
  "nav",
  "onNav",
  "onNavMuted",
  "navActive",
  "onNavActive",
] as const;
export type TabletShades = Record<(typeof TABLET_COLORS)[number], string>;
export type Palette = Record<Mode, Shades> & { tablet: Record<Mode, TabletShades> };

// The apps' own status colors, which a palette has to stay clear of.
export const STATUS: Record<
  Mode,
  Record<"danger" | "dangerSoft" | "warning" | "warningSoft" | "success" | "successSoft", string>
> = {
  light: {
    danger: "#a02a10",
    dangerSoft: "#fbe5de",
    warning: "#754800",
    warningSoft: "#fbebc6",
    success: "#0e5a47",
    successSoft: "#dff0e9",
  },
  dark: {
    danger: "#ffb3a1",
    dangerSoft: "#4a2018",
    warning: "#ffd48a",
    warningSoft: "#43320f",
    success: "#9adcc6",
    successSoft: "#1b3b32",
  },
};

const WHITE = "#ffffff";
const BLACK = "#000000";

type Lab = [l: number, a: number, b: number];
type Lch = { l: number; c: number; h: number };

const linear = (hex: string) =>
  [1, 3, 5].map((at) => {
    const c = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Lab;

export function luminance(hex: string): number {
  const [r, g, b] = linear(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// Björn Ottosson's OKLab, from and to linear sRGB.
function lab(hex: string): Lab {
  const [r, g, b] = linear(hex);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function toLch(hex: string): Lch {
  const [l, a, b] = lab(hex);
  return { l, c: Math.hypot(a, b), h: Math.atan2(b, a) };
}

// How different two colors look: 0 the same, 1 black and white.
export function distance(a: string, b: string): number {
  const [x, y] = [lab(a), lab(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

function rgb({ l, c, h }: Lch): Lab {
  const [a, b] = [c * Math.cos(h), c * Math.sin(h)];
  const x = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const y = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const z = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z,
    -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z,
    -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z,
  ];
}

// A screen can't show every color: too strong a one is made paler, in its own
// hue and lightness, until it can.
export function toHex({ l, c, h }: Lch): string {
  if (l <= 0) return BLACK;
  if (l >= 1) return WHITE;
  const fits = (chroma: number) => rgb({ l, c: chroma, h }).every((v) => v > -0.0005 && v < 1.0005);
  let most = c;
  if (!fits(c)) {
    let least = 0;
    for (let i = 0; i < 12; i += 1) {
      const middle = (least + most) / 2;
      if (fits(middle)) least = middle;
      else most = middle;
    }
    most = least;
  }
  return `#${rgb({ l, c: most, h })
    .map((v) => {
      const s = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
      return Math.round(Math.min(1, Math.max(0, s)) * 255)
        .toString(16)
        .padStart(2, "0");
    })
    .join("")}`;
}

// The nearest shade of a color, going lighter or darker, that is good enough.
// The color itself, untouched, when it already is.
function shade(hex: string, way: "lighter" | "darker", good: (shade: string) => boolean): string {
  if (good(hex)) return hex;
  const from = toLch(hex);
  const step = way === "lighter" ? 0.01 : -0.01;
  for (let l = from.l + step; l > 0 && l < 1; l += step) {
    const tried = toHex({ ...from, l });
    if (good(tried)) return tried;
  }
  return way === "lighter" ? WHITE : BLACK;
}

const clears = (backs: string[], ratio: number) => (color: string) =>
  backs.every((back) => contrast(color, back) >= ratio);

// The words on a color: white where that reads, else black. One of the two
// always has a contrast of at least 4.5.
export const wordsOn = (color: string) => (contrast(WHITE, color) >= 4.5 ? WHITE : BLACK);

// Greys with a trace of the company's hue; none for a company whose color is a grey.
type Grey = (l: number, c: number) => string;
const greys = (of: Lch): Grey => {
  const strength = Math.min(1, of.c / 0.08);
  return (l, c) => toHex({ l, c: c * strength, h: of.h });
};

// How much an entry under the pointer has to differ from the menu.
const SEEN = 1.15;
// Near enough to a status color to be taken for it.
const ALIKE = 0.13;
const ALIKE_SOFT = 0.035;
// Too grey to be taken for any of them.
const QUIET = 0.03;
// From red through orange to yellow, in degrees of OKLCH hue.
const REDS = { from: 12, to: 115 };

function menu(nav: string, active?: [back: string, words: string]) {
  const onNav = wordsOn(nav);
  const back = toLch(nav);
  const front = toLch(onNav);
  const between = (share: number) => toHex({ ...back, l: back.l + (front.l - back.l) * share });
  // The entry under the pointer, and quieter words: as far as reading allows.
  // To be seen, it steps away from the words where a step toward them would hide them.
  const toward = onNav === WHITE ? 1 : -1;
  const field = [0.08, 0.12, 0.16, 0.2, 0.24, -0.06, -0.09, -0.12]
    .map((step) => toHex({ ...back, l: back.l + step * toward }))
    .find((one) => contrast(one, nav) >= SEEN && contrast(onNav, one) >= 4.5);
  const muted = [0.72, 0.8, 0.88].map(between).find(clears([nav, field ?? nav], 4.5)) ?? onNav;
  return {
    nav,
    onNav,
    onNavMuted: muted,
    navField: field ?? nav,
    navActive: active?.[0] ?? onNav,
    onNavActive: active?.[1] ?? nav,
  };
}

// Orange and yellow turn to mud when they are darkened, in degrees of OKLCH hue.
const muddy = (h: number) => {
  const degrees = ((((h * 180) / Math.PI) % 360) + 360) % 360;
  return degrees > 40 && degrees < 120;
};

// The menu of a company that chose none: its main color, deep.
export const deep = (color: string) => {
  const { l, c, h } = toLch(color);
  // A grey's hue is noise.
  const mud = c > QUIET && muddy(h);
  return toHex({ l: Math.min(l, mud ? 0.27 : 0.32), c: Math.min(c, mud ? 0.02 : 0.09), h });
};

function shadesOf(mode: Mode, main: string, menuColor: string | null): Shades {
  const light = mode === "light";
  const own = toLch(main);
  const grey = greys(own);
  const status = STATUS[mode];
  const away = light ? "darker" : "lighter";
  const background = light ? grey(0.965, 0.004) : grey(0.195, 0.012);
  const surface = light ? WHITE : grey(0.235, 0.014);
  const sunken = light ? grey(0.92, 0.009) : grey(0.295, 0.017);
  const text = light ? grey(0.235, 0.015) : grey(0.96, 0.006);

  // At night nothing the size of a button may light up the cab: not brighter
  // than a mid tone, and less vivid.
  const start = light ? main : toHex({ ...own, l: Math.min(own.l, 0.76), c: Math.min(own.c, 0.17) });
  // On every ground an app may put it on, Cab's cards included.
  const accent = shade(start, away, clears([surface, background, sunken], light ? 3 : 4.5));

  // A button is known by its words, so it keeps the company's own color where a
  // mark with none (a tick, a line beside what is chosen) needs a stronger one:
  // a yellow button stays yellow. It only has to be seen on a page or a card.
  const button = light ? shade(main, away, clears([surface, background], 1.15)) : accent;

  // Red words mean trouble in every app. A company in red, orange or amber
  // keeps that for its menu and buttons, and gets quiet links and chosen rows.
  const mistakable = (color: string) => {
    const { c, h } = toLch(color);
    if (c <= QUIET) return false;
    const degrees = (h * 180) / Math.PI;
    return (
      (degrees > REDS.from && degrees < REDS.to) ||
      [status.danger, status.warning].some((one) => distance(color, one) < ALIKE)
    );
  };
  let accentSoft = light
    ? toHex({ l: 0.94, c: Math.min(own.c, 0.032), h: own.h })
    : toHex({ l: 0.32, c: Math.min(own.c, 0.045), h: own.h });
  if ([status.dangerSoft, status.warningSoft].some((one) => distance(accentSoft, one) < ALIKE_SOFT))
    accentSoft = light ? grey(0.925, 0.008) : grey(0.34, 0.01);
  const readable = (color: string) =>
    clears([surface, background, sunken, accentSoft], 4.5)(color) && contrast(color, status.warningSoft) >= 3;
  let link = shade(accent, away, readable);
  if (mistakable(link)) {
    const other = menuColor ? shade(menuColor, away, readable) : null;
    link =
      other && !mistakable(other) && toLch(other).c > QUIET
        ? other
        : light
          ? grey(0.36, 0.02)
          : grey(0.88, 0.01);
  }

  const chosen = menuColor ?? deep(main);
  const night = toLch(chosen);
  return {
    background,
    surface,
    sunken,
    text,
    textMuted: light ? grey(0.485, 0.02) : grey(0.77, 0.018),
    border: light ? grey(0.905, 0.01) : grey(0.335, 0.017),
    control: light ? grey(0.6, 0.02) : grey(0.59, 0.022),
    button,
    onButton: wordsOn(button),
    accent,
    onAccent: wordsOn(accent),
    accentSoft,
    link,
    ...(light
      ? menu(chosen)
      : menu(toHex({ ...night, l: Math.min(night.l, 0.27), c: Math.min(night.c, 0.08) }), [
          accent,
          wordsOn(accent),
        ])),
  };
}

// Cab's own status colors, by day and by night; its menu and top line are dark
// in both, so the night ones are read there.
export const TABLET_STATUS: Record<Mode, Record<"good" | "warning", string>> = {
  light: { good: "#0e5a47", warning: "#754800" },
  dark: { good: "#7fe0c0", warning: "#ffd48a" },
};

// Stricter than the others: words at 12 to 1, quieter ones at 6, on grounds
// that are nearly white by day and nearly black at night.
function tabletShadesOf(mode: Mode, main: string, menuColor: string | null): TabletShades {
  const light = mode === "light";
  const own = toLch(main);
  const grey = greys(own);
  const away = light ? "darker" : "lighter";
  const background = light ? grey(0.985, 0.003) : grey(0.19, 0.008);
  const surface = light ? grey(0.945, 0.008) : grey(0.255, 0.012);
  const grounds = [background, surface];
  // The company's own color, dimmed at night as in the other apps.
  const start = light ? main : toHex({ ...own, l: Math.min(own.l, 0.76), c: Math.min(own.c, 0.17) });
  const button = shade(start, away, clears(grounds, light ? 1.25 : 4.5));
  // It marks the next stop, where a warning says late: an amber company's marks are neutral.
  const marked = shade(start, away, clears(grounds, light ? 3 : 4.5));
  const accent =
    toLch(marked).c > QUIET && distance(marked, TABLET_STATUS[mode].warning) < ALIKE
      ? grey(light ? 0.4 : 0.85, 0.01)
      : marked;
  const { l, c, h } = toLch(menuColor ?? deep(main));
  const nav = shade(
    toHex(light ? { l, c, h } : { l: Math.min(l, 0.25), c: Math.min(c, 0.06), h }),
    "darker",
    (one) => luminance(one) <= (light ? 0.05 : 0.025),
  );
  const back = toLch(nav);
  const navActive = light ? WHITE : toHex({ l: 0.9, c: Math.min(back.c, 0.02), h: back.h });
  return {
    background,
    surface,
    text: light ? grey(0.2, 0.012) : grey(0.965, 0.005),
    textMuted: shade(light ? grey(0.45, 0.02) : grey(0.77, 0.018), away, clears(grounds, 6)),
    border: shade(light ? grey(0.82, 0.015) : grey(0.38, 0.018), away, clears(grounds, 1.5)),
    control: shade(light ? grey(0.6, 0.02) : grey(0.59, 0.022), away, clears(grounds, 3)),
    button,
    onButton: wordsOn(button),
    accent,
    onAccent: wordsOn(accent),
    nav,
    onNav: WHITE,
    onNavMuted: shade(
      toHex({ l: 0.76, c: Math.min(back.c, 0.04), h: back.h }),
      "lighter",
      clears([nav], 4.5),
    ),
    navActive,
    onNavActive: nav,
  };
}

// `main` colors buttons, links and what is chosen; `menuColor` the menu and the
// bars at the top. Both #rrggbb in lowercase.
export const paletteOf = (main: string, menuColor: string | null = null): Palette => ({
  light: shadesOf("light", main, menuColor),
  dark: shadesOf("dark", main, menuColor),
  tablet: {
    light: tabletShadesOf("light", main, menuColor),
    dark: tabletShadesOf("dark", main, menuColor),
  },
});

export const SCHEMES = ["deep", "same", "charcoal", "navy", "blend", "contrast"] as const;
export type Scheme = { name: (typeof SCHEMES)[number]; mainColor: string; menuColor: string | null };

// Menu colors that go with a main one.
export function schemesFor(main: string): Scheme[] {
  const own = toLch(main);
  const turned = (degrees: number) =>
    toHex({ l: 0.32, c: Math.min(Math.max(own.c, 0.05), 0.09), h: own.h + (degrees * Math.PI) / 180 });
  const all: Scheme[] = [
    { name: "deep", mainColor: main, menuColor: null },
    { name: "same", mainColor: main, menuColor: main },
    { name: "charcoal", mainColor: main, menuColor: greys(own)(0.27, 0.012) },
  ];
  const degrees = (own.h * 180) / Math.PI;
  const warm = degrees > REDS.from && degrees < REDS.to;
  const hued = own.c >= 0.03;
  // The neighbors of red and yellow are browns, and a grey has none: navy goes with all of them.
  if (warm || !hued)
    all.push({
      name: "navy",
      mainColor: main,
      menuColor: toHex({ l: 0.32, c: 0.09, h: (265 * Math.PI) / 180 }),
    });
  // A green turns to teal, since olive is mud.
  else
    all.push({
      name: "blend",
      mainColor: main,
      menuColor: turned(muddy(own.h - Math.PI / 4) ? 45 : -45),
    });
  if (hued && !muddy(own.h + Math.PI))
    all.push({ name: "contrast", mainColor: main, menuColor: turned(180) });
  const seen: string[] = [];
  return all.filter((one) => {
    const nav = one.menuColor ?? deep(main);
    if (seen.some((other) => distance(nav, other) < 0.03)) return false;
    seen.push(nav);
    return true;
  });
}
