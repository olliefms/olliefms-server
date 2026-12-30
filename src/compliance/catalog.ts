import type {
  COVERAGE_TYPES,
  ComplianceEnforcement,
  ComplianceKind,
  FILING_TYPES,
  PERMIT_TYPES,
} from "../db/schema/index.js";
import { DRIVER_KIND } from "../fleet/kinds.js";

// The fixed catalog of compliance record types (decision PI1): what each is
// called, who may hold it, and its defaults. A fleet can name anything else
// with type `other`.

export const HOLDER_KINDS = ["company", "truck", "trailer", DRIVER_KIND, "carrier"] as const;
export type HolderKind = (typeof HOLDER_KINDS)[number];

export type TypeDef = {
  label: string;
  holders: readonly HolderKind[];
  carryInCab: boolean;
  enforcement: ComplianceEnforcement;
  // A permit for one move may name the trip it is for.
  forTrip?: true;
  // A state with a weight-distance or highway-use tax: a trip stopping there
  // without one of these in force is warned about at dispatch (PI9).
  requiredIn?: string;
};

const ANY: readonly HolderKind[] = HOLDER_KINDS;
const UNIT: readonly HolderKind[] = ["truck"];
const FLEET_OR_TRUCK: readonly HolderKind[] = ["company", "truck", "carrier"];
// Whoever's authority the trucks run under: the company, or a carrier it is
// leased to.
const AUTHORITY: readonly HolderKind[] = ["company", "carrier"];

const PERMITS: Record<(typeof PERMIT_TYPES)[number], TypeDef> = {
  oversize_overweight: {
    label: "Oversize/overweight permit",
    holders: UNIT,
    carryInCab: true,
    enforcement: "warn",
    forTrip: true,
  },
  trip_permit: { label: "Trip permit", holders: UNIT, carryInCab: true, enforcement: "warn", forTrip: true },
  fuel_permit: { label: "Fuel permit", holders: UNIT, carryInCab: true, enforcement: "warn", forTrip: true },
  ny_hut: {
    label: "New York HUT certificate",
    holders: FLEET_OR_TRUCK,
    carryInCab: true,
    enforcement: "warn",
    requiredIn: "NY",
  },
  kyu: {
    label: "Kentucky KYU license",
    holders: FLEET_OR_TRUCK,
    carryInCab: true,
    enforcement: "warn",
    requiredIn: "KY",
  },
  nm_wdt: {
    label: "New Mexico weight-distance permit",
    holders: FLEET_OR_TRUCK,
    carryInCab: true,
    enforcement: "warn",
    requiredIn: "NM",
  },
  or_weight_mile: {
    label: "Oregon weight-mile tax account",
    holders: FLEET_OR_TRUCK,
    carryInCab: true,
    enforcement: "warn",
    requiredIn: "OR",
  },
  ct_huf: {
    label: "Connecticut highway use fee registration",
    holders: FLEET_OR_TRUCK,
    carryInCab: false,
    enforcement: "warn",
    requiredIn: "CT",
  },
  carb_clean_truck_check: {
    label: "CARB Clean Truck Check",
    holders: UNIT,
    carryInCab: false,
    enforcement: "warn",
    requiredIn: "CA",
  },
  intrastate_authority: {
    label: "Intrastate operating authority",
    holders: AUTHORITY,
    carryInCab: true,
    enforcement: "warn",
  },
  port_access: { label: "Port access registration", holders: ANY, carryInCab: false, enforcement: "warn" },
  twic: { label: "TWIC card", holders: [DRIVER_KIND], carryInCab: false, enforcement: "warn" },
  other: { label: "Permit", holders: ANY, carryInCab: false, enforcement: "warn", forTrip: true },
};

const FILINGS: Record<(typeof FILING_TYPES)[number], TypeDef> = {
  ucr: { label: "UCR registration", holders: AUTHORITY, carryInCab: false, enforcement: "block" },
  ifta_license: {
    label: "IFTA license",
    holders: FLEET_OR_TRUCK,
    carryInCab: true,
    enforcement: "block",
  },
  irp_cab_card: { label: "IRP cab card", holders: UNIT, carryInCab: true, enforcement: "warn" },
  hvut_2290: { label: "HVUT Schedule 1 (Form 2290)", holders: UNIT, carryInCab: true, enforcement: "block" },
  hazmat_registration: {
    label: "PHMSA hazmat registration",
    holders: AUTHORITY,
    carryInCab: true,
    enforcement: "warn",
  },
  scac: { label: "SCAC code", holders: AUTHORITY, carryInCab: false, enforcement: "warn" },
  other: { label: "Filing", holders: ANY, carryInCab: false, enforcement: "warn" },
};

const INSURANCE: Record<(typeof COVERAGE_TYPES)[number], TypeDef> = {
  auto_liability: { label: "Auto liability", holders: ANY, carryInCab: true, enforcement: "block" },
  motor_truck_cargo: { label: "Motor truck cargo", holders: ANY, carryInCab: false, enforcement: "warn" },
  physical_damage: { label: "Physical damage", holders: ANY, carryInCab: false, enforcement: "warn" },
  general_liability: { label: "General liability", holders: ANY, carryInCab: false, enforcement: "warn" },
  workers_comp: { label: "Workers' compensation", holders: ANY, carryInCab: false, enforcement: "warn" },
  occupational_accident: {
    label: "Occupational accident",
    holders: ANY,
    carryInCab: false,
    enforcement: "warn",
  },
  non_trucking_liability: {
    label: "Non-trucking liability",
    holders: ANY,
    carryInCab: true,
    enforcement: "warn",
  },
  bobtail: { label: "Bobtail liability", holders: ANY, carryInCab: true, enforcement: "warn" },
  trailer_interchange: { label: "Trailer interchange", holders: ANY, carryInCab: false, enforcement: "warn" },
  reefer_breakdown: { label: "Reefer breakdown", holders: ANY, carryInCab: false, enforcement: "warn" },
  umbrella: { label: "Umbrella / excess", holders: ANY, carryInCab: false, enforcement: "warn" },
  other: { label: "Insurance policy", holders: ANY, carryInCab: false, enforcement: "warn" },
};

const CATALOG: Record<ComplianceKind, Record<string, TypeDef>> = {
  permit: PERMITS,
  filing: FILINGS,
  insurance: INSURANCE,
};

export const typeDef = (kind: ComplianceKind, type: string): TypeDef | undefined =>
  Object.hasOwn(CATALOG[kind], type) ? CATALOG[kind][type] : undefined;

export const typesOf = (kind: ComplianceKind) => Object.keys(CATALOG[kind]);

export const catalog = () =>
  (Object.keys(CATALOG) as ComplianceKind[]).flatMap((kind) =>
    Object.entries(CATALOG[kind]).map(([type, def]) => ({
      kind,
      type,
      label: def.label,
      holders: [...def.holders],
      carryInCab: def.carryInCab,
      enforcement: def.enforcement,
      forTrip: def.forTrip === true,
      requiredIn: def.requiredIn ?? null,
    })),
  );

// The states that ask for a permit of their own, and which (kind, type).
export const REQUIRED_IN: ReadonlyArray<{
  state: string;
  kind: ComplianceKind;
  type: string;
  label: string;
}> = (Object.keys(CATALOG) as ComplianceKind[]).flatMap((kind) =>
  Object.entries(CATALOG[kind])
    .filter(([, d]) => d.requiredIn)
    .map(([type, d]) => ({ state: d.requiredIn as string, kind, type, label: d.label })),
);
