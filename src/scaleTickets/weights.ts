import type { AxleGroupKind } from "../db/schema/index.js";

// Whether weights read off a scale are within the federal Interstate limits
// (23 CFR 658.17), and what to move when they are not (decisions SC3 to SC5).
// Pure: no database and no clock. State limits, kingpin rules, permits and the
// allowances of 23 USC 127 are not worked out here, and every answer says so.

export const WEIGHT_NOTICE =
  "Checked against federal Interstate limits only. States set their own limits off the Interstate, kingpin " +
  "distances and seasonal limits; a permit's weights and the allowances for auxiliary power units, natural gas " +
  "and battery trucks are not counted.";

export const GROSS_LIMIT = 80_000;
const AXLE_LIMIT = 20_000;
const TANDEM_LIMIT = 34_000;
// Axles spread at most this far count as one tandem.
const TANDEM_SPREAD = 8;
const STEER_RATING = 12_000;
// Rules of thumb for sliding tandems, by the distance between holes.
const POUNDS_PER_HOLE = { fourInch: 250, sixInch: 400 } as const;

export type AxleGroup = {
  kind: AxleGroupKind;
  axles: number;
  weightLbs: number;
  // First axle to last axle of the group, in feet.
  spreadFeet: number | null;
  // Last axle of the group before to this group's first, in feet.
  gapFeet: number | null;
};

export type Weights = { grossLbs: number; axleGroups: AxleGroup[] };

export type WeightCheck = {
  // group: one axle group. bridge: consecutive groups together. gross: it all.
  scope: "group" | "bridge" | "gross";
  // The groups it covers, by index, front to back.
  from: number | null;
  to: number | null;
  weightLbs: number;
  limitLbs: number;
  overLbs: number;
};

export type WeightAdvice =
  | {
      action: "slide_tandems_forward" | "slide_tandems_back";
      minLbs: number;
      maxLbs: number;
      // About how many holes that is; null when no whole number of holes fits.
      holes: { fourInch: number | null; sixInch: number | null };
    }
  | { action: "remove_weight"; minLbs: number }
  | { action: "reload" };

export type NotChecked = "axle_weights" | "group_spread" | "bridge";

export type WeightVerdict = {
  verdict: "over" | "within" | "incomplete";
  checks: WeightCheck[];
  notChecked: NotChecked[];
  advice: WeightAdvice | null;
  // The steer axle is over 12,000 lb: legal, but tires and axles are often
  // rated for less.
  checkSteerRating: boolean;
};

// The bridge formula, to the nearest 500 lb (a tie goes down), for axles whose
// outer two are `feet` apart, to the nearest foot. Axles 8 feet apart or less
// have the tandem limit instead.
export function bridgeLimit(axles: number, feet: number): number {
  if (axles < 2) return AXLE_LIMIT;
  if (feet <= TANDEM_SPREAD) return TANDEM_LIMIT;
  const length = Math.round(feet);
  const formula = 500 * Math.ceil((length * axles) / (axles - 1) + 12 * axles + 36 - 0.5);
  return Math.min(formula, axles * AXLE_LIMIT, GROSS_LIMIT);
}

// One group's limit; null when it depends on a spread not given.
function groupLimit(g: AxleGroup): number | null {
  if (g.axles === 1) return AXLE_LIMIT;
  if (g.spreadFeet !== null) return bridgeLimit(g.axles, g.spreadFeet);
  // Two axles with no spread given are taken as a tandem, the stricter limit.
  return g.axles === 2 ? TANDEM_LIMIT : null;
}

const spreadOf = (g: AxleGroup) => (g.axles === 1 ? 0 : g.spreadFeet);

// First axle to last axle over groups i to j; null when a distance is missing.
function lengthOf(groups: AxleGroup[], i: number, j: number): number | null {
  let feet = 0;
  for (let k = i; k <= j; k++) {
    const g = groups[k] as AxleGroup;
    const spread = spreadOf(g);
    const gap = k === i ? 0 : g.gapFeet;
    if (spread === null || gap === null) return null;
    feet += spread + gap;
  }
  return feet;
}

const isTandem = (g: AxleGroup) => g.axles === 2 && (g.spreadFeet === null || g.spreadFeet <= TANDEM_SPREAD);

const checkOf = (
  scope: WeightCheck["scope"],
  from: number | null,
  to: number | null,
  weightLbs: number,
  limitLbs: number,
): WeightCheck => ({
  scope,
  from,
  to,
  weightLbs,
  limitLbs,
  overLbs: Math.max(0, weightLbs - limitLbs),
});

const holesFor = (min: number, max: number, perHole: number) => {
  const n = Math.ceil(min / perHole);
  return n * perHole <= max ? n : null;
};

export function checkWeights(w: Weights): WeightVerdict {
  const groups = w.axleGroups;
  const checks: WeightCheck[] = [];
  const notChecked = new Set<NotChecked>();
  if (!groups.length) notChecked.add("axle_weights").add("bridge");
  groups.forEach((g, i) => {
    const limit = groupLimit(g);
    if (limit === null) notChecked.add("group_spread");
    else checks.push(checkOf("group", i, i, g.weightLbs, limit));
  });
  const last = groups.length - 1;
  let grossLimit = GROSS_LIMIT;
  for (let i = 0; i <= last; i++) {
    for (let j = i + 1; j <= last; j++) {
      const feet = lengthOf(groups, i, j);
      if (feet === null) {
        notChecked.add("bridge");
        continue;
      }
      const run = groups.slice(i, j + 1);
      const axles = run.reduce((n, g) => n + g.axles, 0);
      let limit = bridgeLimit(axles, feet);
      if (run.length === 2 && run.every(isTandem) && feet >= 36) limit = Math.max(limit, 2 * TANDEM_LIMIT);
      if (i === 0 && j === last) grossLimit = Math.min(grossLimit, limit);
      else
        checks.push(
          checkOf(
            "bridge",
            i,
            j,
            run.reduce((n, g) => n + g.weightLbs, 0),
            limit,
          ),
        );
    }
  }
  checks.push(checkOf("gross", null, null, w.grossLbs, grossLimit));
  const over = checks.some((c) => c.overLbs > 0);
  const unsure = notChecked.has("axle_weights") || notChecked.has("group_spread");
  return {
    verdict: over ? "over" : unsure ? "incomplete" : "within",
    checks,
    notChecked: [...notChecked],
    advice: over ? adviceFor(groups, checks, unsure) : null,
    checkSteerRating: groups.some((g) => g.kind === "steer" && g.axles === 1 && g.weightLbs > STEER_RATING),
  };
}

// What puts it right: take weight off when the gross is over; else slide the
// trailer's tandems when that alone does it; else load it again.
function adviceFor(groups: AxleGroup[], checks: WeightCheck[], unsure: boolean): WeightAdvice | null {
  const gross = checks.find((c) => c.scope === "gross");
  if (gross?.overLbs) return { action: "remove_weight", minLbs: gross.overLbs };
  if (unsure) return null;
  const reload = { action: "reload" } as const;
  const drives = groups.findIndex((g) => g.kind === "drive");
  const trailer = groups.findIndex((g) => g.kind === "trailer");
  const only = (kind: AxleGroupKind) => groups.filter((g) => g.kind === kind).length === 1;
  const slides = only("drive") && only("trailer") && isTandem(groups[trailer] as AxleGroup);
  // Sliding moves nothing off the steer axle or a run of groups that is over.
  const fixable = checks.every(
    (c) => !c.overLbs || (c.scope === "group" && (c.from === drives || c.from === trailer)),
  );
  if (!slides || !fixable) return reload;
  const room = (i: number) => {
    const c = checks.find((x) => x.scope === "group" && x.from === i) as WeightCheck;
    return c.limitLbs - c.weightLbs;
  };
  const forward = room(drives) < 0;
  const need = -room(forward ? drives : trailer);
  let most = room(forward ? trailer : drives);
  // Weight moved onto the drives also counts in every run of groups that
  // takes them in without the trailer; the other way, in none that lacks them.
  for (const c of checks) {
    if (c.scope !== "bridge") continue;
    const has = (i: number) => (c.from as number) <= i && i <= (c.to as number);
    if (has(forward ? trailer : drives) && !has(forward ? drives : trailer)) {
      most = Math.min(most, c.limitLbs - c.weightLbs);
    }
  }
  if (most < need) return reload;
  return {
    action: forward ? "slide_tandems_forward" : "slide_tandems_back",
    minLbs: need,
    maxLbs: most,
    holes: {
      fourInch: holesFor(need, most, POUNDS_PER_HOLE.fourInch),
      sixInch: holesFor(need, most, POUNDS_PER_HOLE.sixInch),
    },
  };
}
