import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import type {
  FacilityContact,
  FacilityHours,
  facility,
  GeocodeStatus,
  LatLng,
  TimezoneSource,
} from "../db/schema/index.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { fields, internal, present } from "./present.js";

// Who may see and change facilities, and what of a facility is shown. Every
// field is shown to a caller who may read facilities; facilities:write answers
// with the facility it changed, so it sees the same fields. Deleting answers
// with no body.

type FacilityRow = typeof facility.$inferSelect;

export type FacilityAddress = {
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  postalCode: string | null;
  country: string;
};

export type FacilityGeocode = {
  status: GeocodeStatus;
  source: "census" | "nominatim" | null;
  matchedAddress: string | null;
  geocodedAt: string | null;
};

export type FacilityView = {
  id: string;
  name: string;
  address: FacilityAddress;
  lat: number | null;
  lng: number | null;
  geocode: FacilityGeocode;
  timezone: string | null;
  timezoneSource: TimezoneSource | null;
  geofenceRadiusMeters: number | null;
  geofencePolygon: LatLng[] | null;
  hours: FacilityHours | null;
  appointmentRequired: boolean | null;
  notes: string | null;
  driverInstructions: string | null;
  tags: string[];
  contacts: FacilityContact[];
  archived: boolean;
  archivedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const SHOWN = fields<FacilityView>()(
  "id",
  "name",
  "address",
  "lat",
  "lng",
  "geocode",
  "timezone",
  "timezoneSource",
  "geofenceRadiusMeters",
  "geofencePolygon",
  "hours",
  "appointmentRequired",
  "notes",
  "driverInstructions",
  "tags",
  "contacts",
  "archived",
  "archivedAt",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const NOTHING = fields<FacilityView>()();

export const facilityFieldMask = (p: SignedIn) =>
  covers(p.scopes, SCOPE.facilitiesRead) || covers(p.scopes, SCOPE.facilitiesWrite) ? SHOWN : NOTHING;

// Facilities have no :self form: a caller reaches all of them or none.
export const facilityReach = (p: SignedIn) => reachOf(p, SCOPE.facilitiesRead);
export const canReadFacility = (p: SignedIn) =>
  inReach(facilityReach(p), { driverProfileIds: [], truckId: null });

export const addressOf = (
  row: Pick<FacilityRow, "addressLine1" | "addressLine2" | "city" | "state" | "postalCode" | "country">,
): FacilityAddress => ({
  line1: row.addressLine1,
  line2: row.addressLine2,
  city: row.city,
  state: row.state,
  postalCode: row.postalCode,
  country: row.country,
});

function viewOf(row: FacilityRow): FacilityView {
  return {
    id: row.id,
    name: row.name,
    address: addressOf(row),
    lat: row.lat,
    lng: row.lng,
    geocode: {
      status: row.geocodeStatus,
      source: row.geocodeSource,
      matchedAddress: row.geocodedAddress,
      geocodedAt: row.geocodedAt?.toISOString() ?? null,
    },
    timezone: row.timezone,
    timezoneSource: row.timezoneSource,
    geofenceRadiusMeters: row.geofenceRadiusMeters,
    geofencePolygon: row.geofencePolygon,
    hours: row.hours,
    appointmentRequired: row.appointmentRequired,
    notes: row.notes,
    driverInstructions: row.driverInstructions,
    tags: row.tags,
    contacts: row.contacts,
    archived: row.archivedAt !== null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const presentFacility = (p: SignedIn, row: FacilityRow) =>
  present(internal(viewOf(row)), facilityFieldMask(p));

// A facility's events go to whoever may read facilities, with old and new
// values. The store names the coordinates as one change (src/facilities/store.ts).
registerEventVisibility(
  "facility",
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.facilitiesRead),
);
registerChangeView<FacilityRow>("facility", {
  view: viewOf,
  mask: (p) => facilityFieldMask(p as SignedIn),
  names: { coordinates: ["lat", "lng"] },
});
