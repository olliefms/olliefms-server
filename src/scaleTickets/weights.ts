import type { AxleCountSource, AxleGroupKind } from "../db/schema/index.js";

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
// Axles 40 inches apart or less count as one (23 CFR 658.5).
const SINGLE_SPREAD = 40 / 12;
const STEER_RATING = 12_000;
// Rules of thumb for sliding tandems, by the distance between holes.
const HOLES = {
  fourInch: { lbs: 250, feet: 4 / 12 },
  sixInch: { lbs: 400, feet: 6 / 12 },
} as const;
// How finely, and how far, a slide is tried when the axle distances are known.
const TRY_LBS = 50;
const MOST_TRIES = 200;

export type AxleGroup = {
  kind: AxleGroupKind;
  axles: number;
  // Where the count comes from: the ticket, the truck's record, or a guess.
  axlesFrom: AxleCountSource;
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

export type NotChecked = "axle_weights" | "axle_count" | "group_spread" | "bridge";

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
  if (axles < 2 || feet <= SINGLE_SPREAD) return AXLE_LIMIT;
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

const isTandem = (g: AxleGroup) =>
  g.axles === 2 && (g.spreadFeet === null || (g.spreadFeet > SINGLE_SPREAD && g.spreadFeet <= TANDEM_SPREAD));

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

// Each limit and what is over it, and what could not be checked.
function checksOf(given: Weights) {
  const groups = given.axleGroups;
  // The groups are the whole truck: when they come to more than the gross
  // entered, the heavier figure counts.
  const grossLbs = Math.max(
    given.grossLbs,
    groups.reduce((n, g) => n + g.weightLbs, 0),
  );
  const checks: WeightCheck[] = [];
  const notChecked = new Set<NotChecked>();
  if (!groups.length) notChecked.add("axle_weights").add("bridge");
  groups.forEach((g, i) => {
    const limit = groupLimit(g);
    if (limit === null) notChecked.add("group_spread");
    else checks.push(checkOf("group", i, i, g.weightLbs, limit));
  });
  if (groups.some((g) => g.axlesFrom === "assumed" && g.axles > 1 && g.weightLbs > AXLE_LIMIT)) {
    notChecked.add("axle_count");
  }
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
  checks.push(checkOf("gross", null, null, grossLbs, grossLimit));
  return { grossLbs, checks, notChecked };
}

export function checkWeights(w: Weights): WeightVerdict {
  const { grossLbs, checks, notChecked } = checksOf(w);
  const groups = w.axleGroups;
  const over = checks.some((c) => c.overLbs > 0);
  const unsure = notChecked.has("axle_weights") || notChecked.has("group_spread");
  return {
    verdict: over ? "over" : unsure ? "incomplete" : "within",
    checks,
    notChecked: [...notChecked],
    advice: over ? adviceFor({ grossLbs, axleGroups: groups }, checks, unsure) : null,
    checkSteerRating: groups.some((g) => g.kind === "steer" && g.axles === 1 && g.weightLbs > STEER_RATING),
  };
}

// What puts it right: take weight off when it is over 80,000 lb; else slide the
// trailer's tandems when that alone does it; else take weight off when the
// axle distances allow less, or load it again. A slide is tried on a copy of
// the weights: forward moves weight from the drives to the trailer's axles and
// shortens the distance between them, back does the opposite.
function adviceFor(w: Weights, checks: WeightCheck[], unsure: boolean): WeightAdvice | null {
  if (w.grossLbs > GROSS_LIMIT) return { action: "remove_weight", minLbs: w.grossLbs - GROSS_LIMIT };
  if (unsure) return null;
  const gross = checks.find((c) => c.scope === "gross");
  const otherwise: WeightAdvice = gross?.overLbs
    ? { action: "remove_weight", minLbs: gross.overLbs }
    : { action: "reload" };
  const groups = w.axleGroups;
  const drives = groups.findIndex((g) => g.kind === "drive");
  const trailer = groups.findIndex((g) => g.kind === "trailer");
  const only = (kind: AxleGroupKind) => groups.filter((g) => g.kind === kind).length === 1;
  if (!only("drive") || !only("trailer") || !isTandem(groups[trailer] as AxleGroup)) return otherwise;
  const covers = (c: WeightCheck, i: number) =>
    c.scope === "gross" || ((c.from as number) <= i && i <= (c.to as number));
  const over = checks.filter((c) => c.overLbs);
  const forward = over.some((c) => covers(c, drives) && !covers(c, trailer));
  const [from, to] = forward ? [drives, trailer] : [trailer, drives];
  const gap = groups[trailer]?.gapFeet ?? null;
  // Weight can leave what holds only the unloaded end. What holds both ends
  // is helped only by the longer distance of a slide back.
  const fixable = over.every(
    (c) => covers(c, from) && (!covers(c, to) || (!forward && gap !== null && c.scope !== "group")),
  );
  if (!fixable) return otherwise;
  const need = Math.max(1, ...over.filter((c) => !covers(c, to)).map((c) => c.overLbs));
  const most = Math.min(
    ...checks.filter((c) => covers(c, to) && !covers(c, from)).map((c) => c.limitLbs - c.weightLbs),
  );
  const cleanAfter = (lbs: number, feet: number) => {
    if (gap === null) return lbs >= need && lbs <= most;
    const moved = groups.map((g, i) => ({
      ...g,
      weightLbs: g.weightLbs + (i === to ? lbs : i === from ? -lbs : 0),
      gapFeet: i === trailer ? gap + (forward ? -feet : feet) : g.gapFeet,
    }));
    if (moved.some((g) => g.weightLbs <= 0 || (g.gapFeet !== null && g.gapFeet <= 0))) return false;
    return checksOf({ grossLbs: w.grossLbs, axleGroups: moved }).checks.every((c) => !c.overLbs);
  };
  if (most < need) return otherwise;
  let [minLbs, maxLbs] = [need, most];
  if (gap !== null) {
    // The hole spacing that is worst for the distance.
    const feetPerLb = forward
      ? HOLES.fourInch.feet / HOLES.fourInch.lbs
      : HOLES.sixInch.feet / HOLES.sixInch.lbs;
    const tries: number[] = [];
    for (let lbs = need; lbs < most && tries.length < MOST_TRIES; lbs += TRY_LBS) tries.push(lbs);
    if (tries.length < MOST_TRIES) tries.push(most);
    const clean = tries.filter((lbs) => cleanAfter(lbs, lbs * feetPerLb));
    if (!clean.length) return otherwise;
    [minLbs, maxLbs] = [clean[0] as number, clean.at(-1) as number];
  }
  const holesOf = (hole: { lbs: number; feet: number }) => {
    for (let n = Math.ceil(minLbs / hole.lbs); n * hole.lbs <= maxLbs; n++) {
      if (cleanAfter(n * hole.lbs, n * hole.feet)) return n;
    }
    return null;
  };
  return {
    action: forward ? "slide_tandems_forward" : "slide_tandems_back",
    minLbs,
    maxLbs,
    holes: { fourInch: holesOf(HOLES.fourInch), sixInch: holesOf(HOLES.sixInch) },
  };
}
