import { haversineMiles } from "../ifta/distance.js";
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
  // The way there, and which service answered it: read only for a route
  // (src/routing/route.ts), null everywhere else and when it is not known.
  line?: Point[] | null;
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
