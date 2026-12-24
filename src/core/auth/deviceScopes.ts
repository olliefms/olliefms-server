import type { Feature, FeaturesOff } from "../../features/catalog.js";
import { SCOPE, type Scope } from "./scopes.js";

// What a truck's tablet may do, decided by the company: a default for every
// truck and, where a truck needs its own, that truck's values
// (docs/operations/truck-tablets.md). A tablet's scopes are worked out from
// these on every request (tabletScopes) and stored nowhere, so a choice counts
// from the tablet's next request and an upgrade never needs a tablet paired
// again. Nothing here is a scope string: a choice can only pick among
// FEATURE_SCOPES below, so no stored value gives a tablet more than
// TRUCK_DEVICE_SCOPES.

// Always held, whatever is chosen: who it is and what it drives, and where the
// truck is.
const BASE_SCOPES: readonly Scope[] = [SCOPE.meRead, SCOPE.positionsWriteSelf];

// A device acts for its truck, so every record scope here is a :self one. The
// permit book has no scope of its own (it is read with me:read), so its routes
// ask assertTabletFeature (src/policy/devices.ts) instead.
// Check calls, hours and dropping a trailer need the truck's current stop, so
// each also reads its own trips; only trip marks arrivals and departures.
const OWN_TRIPS = [SCOPE.tripsReadSelf, SCOPE.stopsReadSelf] as const;
const FEATURE_SCOPES = {
  trip: [SCOPE.loadsReadSelf, ...OWN_TRIPS, SCOPE.stopsWriteSelf],
  checkCalls: [...OWN_TRIPS, SCOPE.checkCallsReadSelf, SCOPE.checkCallsWriteSelf],
  trailers: [...OWN_TRIPS, SCOPE.assetsWriteSelf],
  hours: [...OWN_TRIPS, SCOPE.hosReadSelf, SCOPE.hosWriteSelf],
  permitBook: [],
  defects: [SCOPE.maintenanceReadSelf, SCOPE.maintenanceWriteSelf],
  // The same scopes as defects, so what each sends asks assertTabletFeature.
  // Reading a defect, or saying it was seen, belongs to both.
  inspections: [SCOPE.maintenanceReadSelf, SCOPE.maintenanceWriteSelf],
  scaleTickets: [SCOPE.scaleTicketsReadSelf, SCOPE.scaleTicketsWriteSelf],
  photos: [SCOPE.blobsReadSelf, SCOPE.blobsWriteSelf],
} as const satisfies Record<string, readonly Scope[]>;

export type TabletFeature = keyof typeof FEATURE_SCOPES;
export const TABLET_FEATURES = Object.keys(FEATURE_SCOPES) as TabletFeature[];

// In the catalogue's order, the one GET /v1/me lists them in.
function scopesOf(features: readonly TabletFeature[]): Scope[] {
  const held = new Set([...BASE_SCOPES, ...features.flatMap((f): readonly Scope[] => FEATURE_SCOPES[f])]);
  return Object.values(SCOPE).filter((s) => held.has(s));
}

// The most a truck device may ever hold: every feature on. Whoever pairs a
// tablet, or switches a feature on, must cover all of it.
export const TRUCK_DEVICE_SCOPES: readonly Scope[] = Object.freeze(scopesOf(TABLET_FEATURES));

// The features any one of which would give a tablet one of these scopes. Empty
// for a scope no tablet can hold.
export const featuresGiving = (scopes: readonly Scope[]): TabletFeature[] =>
  TABLET_FEATURES.filter((f) => FEATURE_SCOPES[f].some((s: Scope) => scopes.includes(s)));

// How often a tablet sends where the truck is while it is off its charger:
// as usual, less often, or not at all until it is back on.
export const OFF_CHARGER_MODES = ["normal", "less", "paused"] as const;
export type OffChargerMode = (typeof OFF_CHARGER_MODES)[number];

// The features, and how the tablet sends its location. Only the features decide
// scopes. The seconds are between points while the truck moves; parked, a
// tablet sends one every 5 minutes, or every PARKED_LESS_MINUTES in `less`.
export type TabletSettings = Record<TabletFeature, boolean> & {
  locationSeconds: number;
  locationOffCharger: OffChargerMode;
  locationOffChargerSeconds: number;
};
export type OwnTabletSettings = Partial<TabletSettings>;
export const PARKED_LESS_MINUTES = 30;

// The seconds allowed. The slowest stays under the ten minutes past which IFTA
// counts the miles between two points as an estimate (GAP_MS,
// src/ifta/distance.ts), with a minute to spare for a late point.
export const LOCATION_SECONDS = {
  locationSeconds: { min: 10, max: 60 },
  locationOffChargerSeconds: { min: 60, max: 540 },
} as const;

// What a company that has chosen nothing gets. A feature added in a later
// release starts as false here: an upgrade never gives a paired tablet access
// nobody chose.
export const DEFAULT_TABLET_SETTINGS: Readonly<TabletSettings> = Object.freeze({
  trip: true,
  checkCalls: true,
  trailers: true,
  hours: true,
  permitBook: true,
  defects: false,
  inspections: false,
  scaleTickets: false,
  photos: false,
  locationSeconds: 15,
  locationOffCharger: "less",
  locationOffChargerSeconds: 300,
});
export const TABLET_SETTING_NAMES = Object.keys(DEFAULT_TABLET_SETTINGS) as (keyof TabletSettings)[];

function allowed(name: keyof TabletSettings, value: unknown): boolean {
  if (name === "locationOffCharger") return OFF_CHARGER_MODES.includes(value as OffChargerMode);
  if (name === "locationSeconds" || name === "locationOffChargerSeconds") {
    const { min, max } = LOCATION_SECONDS[name];
    return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
  }
  return typeof value === "boolean";
}

// A stored value as the choices it makes. A name this release does not know,
// and a value it does not allow, chooses nothing.
export function ownTabletSettings(stored: unknown): OwnTabletSettings {
  if (stored === null || typeof stored !== "object") return {};
  const given = stored as Record<string, unknown>;
  return Object.fromEntries(
    TABLET_SETTING_NAMES.flatMap((name) =>
      Object.hasOwn(given, name) && allowed(name, given[name]) ? [[name, given[name]]] : [],
    ),
  );
}

// The company feature (src/features/catalog.ts) each of these is part of. The
// permit book is not here: it shows papers and changes none, and it has its own
// switch above.
const PART_OF: Partial<Record<TabletFeature, Feature>> = {
  hours: "hours_of_service",
  defects: "maintenance",
  inspections: "inspections",
  scaleTickets: "scale_tickets",
};

// The settings in use: the truck's own, else the company's, else the default.
// What the whole company switched off is off on its tablets, whatever they say.
export function tabletSettings(off: FeaturesOff, company: unknown, truck?: unknown): TabletSettings {
  const settings = {
    ...DEFAULT_TABLET_SETTINGS,
    ...ownTabletSettings(company),
    ...ownTabletSettings(truck),
  };
  for (const f of TABLET_FEATURES) {
    const part = PART_OF[f];
    if (part && off.has(part)) settings[f] = false;
  }
  return settings;
}

export const tabletScopes = (settings: TabletSettings): Scope[] =>
  scopesOf(TABLET_FEATURES.filter((f) => settings[f]));

// The scopes a truck's tablet holds. A company that switched inspections off
// still wants a report signed before that and sent after, so a tablet that was
// chosen to make them keeps their scopes; the routes judge the rest by its
// settings and by when it was signed (src/inspections/routes.ts).
export const scopesOfTablet = (off: FeaturesOff, company: unknown, truck?: unknown): Scope[] =>
  tabletScopes({
    ...tabletSettings(off, company, truck),
    inspections: choseInspections(company, truck),
  });
export const choseInspections = (company: unknown, truck?: unknown): boolean =>
  tabletSettings(new Map(), company, truck).inspections;
