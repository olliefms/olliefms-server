import { haversineMiles } from "../ifta/distance.js";
import type { LegIssue, Point, RoutedLeg } from "./legs.js";
import { splitLine } from "./line.js";
import { STREETS_MPH, secondsLeft } from "./pace.js";
import { METERS_PER_MILE, ROUTE_CREDIT, ROUTES_HAZMAT, type RouteProvider } from "./router.js";

// A trip's or a load's route as a map draws it: each leg's line by road, or a
// straight one where the road is not known, in two parts, driven and ahead.
// Pure: no database, no network.

// What bears on how far along it is, for each stop of the route in order (a
// leg ends at each; a load's first stop ends none).
export type StopTimes = { id: string; arrivedAt: Date | null; departedAt: Date | null };
export type TruckFix = Point & { recordedAt: Date };

export const ROUTE_ISSUES = [
  "waiting",
  "no_previous_trip",
  "no_coordinates",
  "no_route",
  "not_known",
] as const;
export type RouteIssue = (typeof ROUTE_ISSUES)[number];
export const ROUTE_STATUSES = ["ready", "pending", "incomplete", "off"] as const;
export const LEG_PROGRESS = ["done", "current", "ahead"] as const;

export type LineString = { type: "LineString"; coordinates: Array<[number, number]> };

export type RouteLegView = {
  fromStopId: string | null;
  stopId: string;
  loaded: boolean;
  kind: "road" | "straight" | null;
  provider: RouteProvider | null;
  progress: (typeof LEG_PROGRESS)[number];
  miles: number | null;
  hazmat: "none" | "routed" | "not_checked";
  issue: RouteIssue | null;
  driven: LineString | null;
  ahead: LineString | null;
};

export type RouteView = {
  provider: RouteProvider | null;
  status: (typeof ROUTE_STATUSES)[number];
  attribution: string | null;
  truck: {
    recordedAt: string;
    onRoute: boolean;
    milesFromRoute: number;
    milesToNextStop: number | null;
    minutesToNextStop: number | null;
  } | null;
  legs: RouteLegView[];
};

// A truck this near the line is on the route, and one this near is still
// placed along it (at a truck stop, on a detour); farther off, where along the
// route it is says nothing.
const ON_ROUTE_MILES = 1;
const NEAR_ROUTE_MILES = 5;

const tenth = (n: number) => Math.round(n * 10) / 10;

const lineString = (points: readonly Point[]): LineString => ({
  type: "LineString",
  coordinates: points.map((p) => [p.lng, p.lat]),
});

// The leg being driven, by its place in legs, and since when: the first whose
// stop, like every later one, has no arrival, once the stop before it is left.
export function currentLeg(
  legs: ReadonlyArray<{ stopId: string }>,
  stops: readonly StopTimes[],
  // When a trip set off for its first stop; null for one that has not, or is
  // over, and for a load, whose legs start at its first stop.
  startedAt: Date | null,
): { at: number; since: Date } | null {
  const reached = stops.findLastIndex((s) => s.arrivedAt !== null);
  const next = stops[reached + 1];
  const since = reached < 0 ? startedAt : (stops[reached]?.departedAt ?? null);
  const at = next ? legs.findIndex((l) => l.stopId === next.id) : -1;
  return at < 0 || since === null ? null : { at, since };
}

// Where along a leg by road a truck is; null when no road is known. miles: left
// by road to its stop, null when it is too far off the line to say. Never less
// than straight to the line's end: it may be past that, or beside it. minutes:
// what those miles take, driving, where the service said.
export function alongLeg(leg: RoutedLeg, at: Point) {
  if (!leg.line) return null;
  const cut = splitLine(leg.line, at);
  const off = cut.metersOff / METERS_PER_MILE;
  const near = off <= NEAR_ROUTE_MILES;
  const end = leg.line.at(-1) as Point;
  const left = Math.max((leg.miles ?? 0) * cut.left, haversineMiles(at.lat, at.lng, end.lat, end.lng));
  const known = near && leg.miles !== null;
  // Two stops at one place: nobody was asked, and streets are all there is.
  const seconds = !known
    ? null
    : leg.miles === 0
      ? (left / STREETS_MPH) * 3_600
      : secondsLeft(leg.pace, left, leg.miles as number);
  return {
    cut,
    off,
    near,
    miles: known ? tenth(left) : null,
    minutes: seconds === null ? null : Math.round(seconds / 60),
  };
}

export function routeView(input: {
  provider: RouteProvider | null;
  legs: readonly RoutedLeg[];
  stops: readonly StopTimes[];
  current: { at: number; since: Date } | null;
  // Where the truck was last, for a caller shown it.
  fix: TruckFix | null;
  // Whether the service will still be asked for what is missing.
  asked: boolean;
}): RouteView {
  const { provider, stops, current } = input;
  const reached = stops.findLastIndex((s) => s.arrivedAt !== null);
  const places = new Map(stops.map((s, i) => [s.id, i]));
  // A position from before this leg began says nothing of how far along it is.
  const fix = current && input.fix && input.fix.recordedAt >= current.since ? input.fix : null;
  let truck: RouteView["truck"] = null;
  const legs = input.legs.map((leg, i): RouteLegView => {
    const place = places.get(leg.stopId) ?? 0;
    const progress = place <= reached ? "done" : i === current?.at ? "current" : "ahead";
    const road = provider !== null && leg.line ? leg.line : null;
    const line = road ?? (leg.from && leg.to ? [leg.from, leg.to] : null);
    const miles = provider === null || leg.miles === null ? null : tenth(leg.miles);
    let parts: { driven: readonly Point[] | null; ahead: readonly Point[] | null } =
      progress === "done" ? { driven: line, ahead: null } : { driven: null, ahead: line };
    const along = progress === "current" && road && fix ? alongLeg(leg, fix) : null;
    if (along && fix) {
      const { cut, off, near } = along;
      truck = {
        recordedAt: fix.recordedAt.toISOString(),
        onRoute: off <= ON_ROUTE_MILES,
        milesFromRoute: tenth(off),
        milesToNextStop: along.miles,
        minutesToNextStop: along.minutes,
      };
      if (near) parts = { driven: cut.driven, ahead: cut.ahead };
    }
    return {
      fromStopId: stops[place - 1]?.id ?? null,
      stopId: leg.stopId,
      loaded: leg.loaded,
      kind: road ? "road" : line ? "straight" : null,
      provider: road ? (leg.provider ?? null) : null,
      progress,
      miles,
      hazmat: hazmatOf(leg, road !== null),
      issue: provider === null ? offIssue(leg.why) : road ? null : issueOf(leg, input.asked),
      driven: parts.driven && lineString(parts.driven),
      ahead: parts.ahead && lineString(parts.ahead),
    };
  });
  // By who answered: a service just changed for another still has lines here.
  const answered = input.legs.flatMap((l) =>
    provider && l.line && l.provider ? [ROUTE_CREDIT[l.provider]] : [],
  );
  const credit = [...new Set(answered)].join(" | ") || null;
  return {
    provider,
    status:
      provider === null
        ? "off"
        : legs.some((l) => l.issue === "waiting")
          ? "pending"
          : legs.some((l) => l.issue !== null)
            ? "incomplete"
            : "ready",
    attribution: credit,
    truck,
    legs,
  };
}

// A leg by road that nobody answered goes nowhere: two stops at one place.
function hazmatOf(leg: RoutedLeg, road: boolean): RouteLegView["hazmat"] {
  if (!leg.hazmat || (road && !leg.provider)) return "none";
  return road && leg.provider && ROUTES_HAZMAT[leg.provider] ? "routed" : "not_checked";
}

// With no service, only what would keep a straight line from being drawn.
const offIssue = (why: LegIssue | "waiting" | null): RouteIssue | null =>
  why === "no_previous_trip" || why === "no_coordinates" ? why : null;

// Why a leg has no road. One whose miles are known but not its line was
// answered before lines were kept.
function issueOf(leg: RoutedLeg, asked: boolean): RouteIssue {
  if (leg.why !== null && leg.why !== "waiting") return leg.why;
  return asked ? "waiting" : "not_known";
}
