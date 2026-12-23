import type { MilesFillMode } from "../config.js";
import { type MilesSource, milesSourceOf } from "../db/schema/miles.js";
import { haversineMiles } from "../ifta/distance.js";
import type { Pace } from "./pace.js";
import type { RouteProvider } from "./router.js";

// A trip or a load as the legs it drives, and what they add up to. Pure: no database, no
// network. src/routing/store.ts reads the stops and the distances.

export type Point = { lat: number; lng: number };

// A stop of the trip not skipped, or of the load, in order.
export type PathStop = {
  id: string;
  type: string;
  loadId: string | null;
  hazmat: boolean;
  at: Point | null;
};

// A leg ends at its stop. The first comes from where the trip before ended.
export type Leg = {
  stopId: string;
  from: Point | null;
  to: Point | null;
  // Freight is aboard: these are the loaded miles, the rest deadhead.
  loaded: boolean;
  hazmat: boolean;
};

export const LEG_ISSUES = ["no_previous_trip", "no_coordinates", "no_route"] as const;
export type LegIssue = (typeof LEG_ISSUES)[number];
// waiting: the routing service has not been asked yet, or has not answered.
export type RoutedLeg = Leg & {
  miles: number | null;
  why: LegIssue | "waiting" | null;
  // The way there, its time, and which service answered: read only for a route
  // (src/routing/route.ts), null everywhere else and when it is not known.
  line?: Point[] | null;
  pace?: Pace | null;
  provider?: RouteProvider | null;
};

// Coordinates as distances are kept by.
const rounded = (n: number) => Math.round(n * 1e5) / 1e5 + 0;
export const roundPoint = (p: Point): Point => ({ lat: rounded(p.lat), lng: rounded(p.lng) });

// From which stop to which each load is aboard, by place in the list. A load
// picked up here is aboard from its first pickup, else from the relay before
// its first stop here, else from the start (the drive to the first stop too,
// when that is its own); and to its last delivery, else to
// the relay after its last stop here, else to the end.
function carried(stops: readonly PathStop[]) {
  const relays = stops.flatMap((s, i) => (s.type === "relay" ? [i] : []));
  const loads = new Set(stops.flatMap((s) => (s.loadId === null ? [] : [s.loadId])));
  const out = [...loads].map((id) => {
    const own = stops.flatMap((s, i) => (s.loadId === id ? [i] : []));
    const first = own[0] as number;
    const last = own.at(-1) as number;
    const pickup = own.find((i) => stops[i]?.type === "pickup");
    const delivery = own.findLast((i) => stops[i]?.type === "delivery");
    return {
      from: pickup ?? relays.findLast((i) => i < first) ?? (first === 0 ? -1 : 0),
      to: delivery ?? relays.find((i) => i > last) ?? stops.length - 1,
      hazmat: own.some((i) => stops[i]?.hazmat),
    };
  });
  // Freight handed over at both ends, with no load named.
  if (!out.length && relays.length > 1) {
    out.push({ from: relays[0] as number, to: relays.at(-1) as number, hazmat: false });
  }
  return out;
}

export function legsOf(stops: readonly PathStop[], start: Point | null): Leg[] {
  const freight = carried(stops);
  return stops.map((s, i) => {
    const aboard = freight.filter((f) => f.from < i && i <= f.to);
    return {
      stopId: s.id,
      from: i === 0 ? start : (stops[i - 1]?.at ?? null),
      to: s.at,
      loaded: aboard.length > 0,
      hazmat: aboard.some((f) => f.hazmat),
    };
  });
}

// What a routing service's answer is worth. A route shorter than the straight
// line was measured from roads far from the two places: not an answer for them.
export const believable = (miles: number, from: Point, to: Point) =>
  miles + 2 >= haversineMiles(from.lat, from.lng, to.lat, to.lng);

export type Suggestion = {
  // Null while a leg that counts toward it is not known.
  loaded: number | null;
  deadhead: number | null;
  status: "ready" | "pending" | "incomplete";
  issues: LegIssue[];
  legs: Array<{ stopId: string; miles: number | null; loaded: boolean }>;
};

const tenth = (n: number) => Math.round(n * 10) / 10;

// The miles suggested for a trip; null with fewer than two stops, where there
// is no trip to measure yet.
export function suggestionOf(legs: readonly RoutedLeg[]): Suggestion | null {
  if (legs.length < 2) return null;
  const total = (loaded: boolean) => {
    const own = legs.filter((l) => l.loaded === loaded);
    return own.some((l) => l.miles === null)
      ? null
      : tenth(own.reduce((sum, l) => sum + (l.miles as number), 0));
  };
  const issues = LEG_ISSUES.filter((issue) => legs.some((l) => l.why === issue));
  return {
    loaded: total(true),
    deadhead: total(false),
    status: legs.some((l) => l.why === "waiting") ? "pending" : issues.length ? "incomplete" : "ready",
    issues,
    legs: legs.map((l) => ({
      stopId: l.stopId,
      miles: l.miles === null ? null : tenth(l.miles),
      loaded: l.loaded,
    })),
  };
}

// A load's own legs: from its first stop to its last, however trips carry it.
// Which are loaded, and hazardous, is said as for a trip, so a trip that makes
// just these stops drives the same legs.
export const loadLegsOf = (stops: readonly PathStop[]): Leg[] => legsOf(stops, null).slice(1);

export const LOAD_LEG_ISSUES = ["no_delivery", "no_coordinates", "no_route"] as const;
export type LoadLegIssue = (typeof LOAD_LEG_ISSUES)[number];

export type LoadSuggestion = {
  // Null while a leg is not known, or freight picked up is not delivered.
  miles: number | null;
  status: "ready" | "pending" | "incomplete";
  issues: LoadLegIssue[];
  legs: Array<{ stopId: string; miles: number | null }>;
};

// The miles suggested for a load, from its first pickup to its last delivery;
// null with fewer than two stops. delivers: its last stop is a delivery.
export function loadSuggestionOf(legs: readonly RoutedLeg[], delivers: boolean): LoadSuggestion | null {
  if (!legs.length) return null;
  const issues = LOAD_LEG_ISSUES.filter((issue) =>
    issue === "no_delivery" ? !delivers : legs.some((l) => l.why === issue),
  );
  const known = delivers && legs.every((l) => l.miles !== null);
  return {
    miles: known ? tenth(legs.reduce((sum, l) => sum + (l.miles as number), 0)) : null,
    status: legs.some((l) => l.why === "waiting") ? "pending" : issues.length ? "incomplete" : "ready",
    issues,
    legs: legs.map((l) => ({ stopId: l.stopId, miles: l.miles === null ? null : tenth(l.miles) })),
  };
}

// ---- filling miles in ----

// One number on a record (a trip's loaded or deadhead miles, a load's miles),
// as the columns hold it, and what the truck route gives for it.
// rough: part of the route is from the built-in map of main roads. closed: the
// record is completed, so a number it has stays.
export type MilesField = {
  miles: string | null;
  source: MilesSource | null;
  known: number | null;
  rough: boolean;
  closed: boolean;
};

// What fills empty miles in: a routing service's route (auto), the built-in
// map's too (all), or nothing (no routing, or MILES_FILL=suggest).
export type Fills = "auto" | "all" | "none";
// The same for a server that asks this service. The built-in map only stands in for
// one for a while, so a company that takes the map's miles waits for the service's.
export const fillsBy = (provider: RouteProvider | null, mode: MilesFillMode): Fills =>
  provider === null || mode === "suggest" ? "none" : provider === "highways" ? mode : "auto";
const fillable = (f: MilesField, fills: Fills) => fills === "all" || (fills === "auto" && !f.rough);

export const isRough = (legs: readonly RoutedLeg[]) => legs.some((l) => l.provider === "highways");

// What is said of a record's miles while the built-in map stands in on its legs for
// the service that will still be asked (asked): not settled, and nothing for a
// person to enter meanwhile, as a number entered would stay.
export function whileStoodIn<S extends { status: "ready" | "pending" | "incomplete" }>(
  s: S,
  legs: readonly RoutedLeg[],
  fields: readonly MilesField[],
  by: { provider: RouteProvider | null; asked: boolean },
): S & { review: MilesReview | null } {
  const stoodIn = by.asked && by.provider !== null && by.provider !== "highways" && isRough(legs);
  const status = stoodIn ? "pending" : s.status;
  const own = stoodIn ? fields.filter((f) => !f.rough) : fields;
  return { ...s, status, review: reviewOf(status, own) };
}

// A person's number, or one left empty for a person.
const byHand = (f: MilesField) => f.source === "entered" || milesSourceOf(f.miles, f.source) === "entered";
const numberOf = (miles: string | null) => (miles === null ? null : Number(miles));

// What a record's number becomes; undefined: it stays. A person's number
// always stays. Otherwise it is the route's, or empty while that is not known,
// so a calculated number never outlives the stops it was for. Where the route's
// is not to be filled in, one filled in before stays only while it still fits.
export function refill(f: MilesField, fills: Fills): { miles: number | null } | undefined {
  if (byHand(f)) return undefined;
  const now = numberOf(f.miles);
  if (now === f.known || (f.closed && now !== null)) return undefined;
  if (fillable(f, fills)) return { miles: f.known };
  return now === null ? undefined : { miles: null };
}

// Why a person should look at a record's miles. incomplete: a number is
// missing and the route can't give it (issues). differs: an entered number is
// far from the route's. empty: the route gives a number, but it is not filled in
// (for the moment before it is, too).
export const MILES_REVIEWS = ["incomplete", "differs", "empty"] as const;
export type MilesReview = (typeof MILES_REVIEWS)[number];

// Practical and billing miles differ by a few percent; more is worth a look.
// The built-in map can itself be that far off, so it takes twice as much.
const DIFFERS_SHARE = 0.1;
const DIFFERS_MILES = 5;

export function reviewOf(
  status: "ready" | "pending" | "incomplete",
  fields: readonly MilesField[],
): MilesReview | null {
  const found = new Set(
    fields.map((f): MilesReview | null => {
      const now = numberOf(f.miles);
      if (f.known === null) return now === null && status === "incomplete" ? "incomplete" : null;
      if (now === null) return "empty";
      if (f.closed) return null;
      const off = Math.abs(now - f.known);
      return byHand(f) && off > DIFFERS_MILES && off > f.known * DIFFERS_SHARE * (f.rough ? 2 : 1)
        ? "differs"
        : null;
    }),
  );
  return MILES_REVIEWS.find((r) => found.has(r)) ?? null;
}

// As the API shows them, beside the record's own miles.
export type ReviewedSuggestion = Suggestion & { review: MilesReview | null };
export type ReviewedLoadSuggestion = LoadSuggestion & { review: MilesReview | null };
