import type { Principal, SignedIn } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { type CarrierCheck, type FilingRow, IFTA_RETURN_KIND, type ReturnFigures } from "../ifta/returns.js";
import {
  IFTA_PROFILE_KIND,
  IFTA_SHEET_KIND,
  type JurisdictionMiles,
  type ProfileView,
  type SheetView,
  type TruckDay,
} from "../ifta/store.js";
import { fields, internal, present } from "./present.js";
import type { FieldSet } from "./types.js";

// Who may see and change IFTA records (decision IF16).
// - ifta:read reads the profile, miles per jurisdiction, GPS days, trip
//   sheets, rates, returns, filings and the carrier check. When and where a
//   truck crossed a border, and a day's first and last fix, are positions,
//   so they are shown only with positions:read too; without it a crossing
//   shows its jurisdictions and odometer.
// - The carrier check's charges (expense ids, vendors, amounts), and the
//   expense ids in a return's warnings, need expenses:read; totals are part
//   of the return and the check.
// - ifta:write sets the profile, keeps trip sheets, asks for a recompute and
//   records and corrects filings.

export const mayReadIfta = (p: SignedIn) => hasScope(p.scopes, SCOPE.iftaRead);

export type IftaProfileOut = {
  id: string;
  baseJurisdiction: string;
  licenseRecordId: string | null;
  licenseNumber: string | null;
  licenseExpiresOn: string | null;
  notes: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
};

const profileViewOf = (row: ProfileView): IftaProfileOut => ({
  id: row.id,
  baseJurisdiction: row.baseJurisdiction,
  licenseRecordId: row.licenseRecordId,
  licenseNumber: row.licenseNumber,
  licenseExpiresOn: row.licenseExpiresOn,
  notes: row.notes,
  createdBy: row.createdBy,
  updatedBy: row.updatedBy,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const PROFILE_ALL = fields<IftaProfileOut>()(
  "id",
  "baseJurisdiction",
  "licenseRecordId",
  "licenseNumber",
  "licenseExpiresOn",
  "notes",
  "createdBy",
  "updatedBy",
  "createdAt",
  "updatedAt",
);
const profileMask = (p: SignedIn): FieldSet<IftaProfileOut> => (mayReadIfta(p) ? PROFILE_ALL : new Set());

export const presentIftaProfile = (p: SignedIn, row: ProfileView) =>
  present(internal(profileViewOf(row)), profileMask(p));

export type TripSheetOut = {
  id: string;
  truckId: string;
  unitNumber: string;
  driverId: string | null;
  startOn: string;
  endOn: string;
  origin: string | null;
  destination: string | null;
  route: string | null;
  odometerStart: number | null;
  odometerEnd: number | null;
  odometerMiles: number | null;
  miles: number;
  exemptMiles: number;
  lines: SheetView["lines"];
  notes: string | null;
  archived: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const n = (v: string | null) => (v === null ? null : Number(v));

const sheetViewOf = (row: SheetView): TripSheetOut => {
  const start = n(row.odometerStart);
  const end = n(row.odometerEnd);
  return {
    id: row.id,
    truckId: row.truckId,
    unitNumber: row.unitNumber,
    driverId: row.driverId,
    startOn: row.startOn,
    endOn: row.endOn,
    origin: row.origin,
    destination: row.destination,
    route: row.route,
    odometerStart: start,
    odometerEnd: end,
    odometerMiles: start !== null && end !== null ? Math.round((end - start) * 10) / 10 : null,
    miles: row.miles,
    exemptMiles: row.exemptMiles,
    lines: row.lines,
    notes: row.notes,
    archived: row.archivedAt !== null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
};

const SHEET_ALL = fields<TripSheetOut>()(
  "id",
  "truckId",
  "unitNumber",
  "driverId",
  "startOn",
  "endOn",
  "origin",
  "destination",
  "route",
  "odometerStart",
  "odometerEnd",
  "odometerMiles",
  "miles",
  "exemptMiles",
  "lines",
  "notes",
  "archived",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const sheetMask = (p: SignedIn): FieldSet<TripSheetOut> => (mayReadIfta(p) ? SHEET_ALL : new Set());

export const presentTripSheet = (p: SignedIn, row: SheetView) =>
  present(internal(sheetViewOf(row)), sheetMask(p));

export const presentDistance = (p: SignedIn, rows: JurisdictionMiles[]) => (mayReadIfta(p) ? rows : []);

export function presentTruckDays(p: SignedIn, days: TruckDay[]) {
  if (!mayReadIfta(p)) return [];
  const where = hasScope(p.scopes, SCOPE.positionsRead);
  return days.map((d) => ({
    ...d,
    // When and where a truck was are positions: a crossing's minute on a
    // known road, or a day's first and last fix, says as much as a point.
    firstFixAt: where ? (d.firstFixAt?.toISOString() ?? null) : null,
    lastFixAt: where ? (d.lastFixAt?.toISOString() ?? null) : null,
    crossings: d.crossings.map((c) => ({
      at: where ? c.at.toISOString() : null,
      from: c.from,
      to: c.to,
      odometer: c.odometer,
      estimated: c.estimated,
      lat: where ? c.lat : null,
      lng: where ? c.lng : null,
    })),
  }));
}

// A return's figures. Its warnings name fuel expenses; without
// expenses:read they keep their message but not the expense's id.
export function presentFigures(p: SignedIn, f: ReturnFigures): ReturnFigures {
  if (hasScope(p.scopes, SCOPE.expensesRead)) return f;
  return { ...f, warnings: f.warnings.map(({ expenseId: _, ...w }) => w) };
}

// What an export may hold beyond the return: crossing times and places and
// raw GPS readings (positions:read), fuel purchases (expenses:read).
export const outputAccess = (p: SignedIn) => ({
  positions: hasScope(p.scopes, SCOPE.positionsRead),
  expenses: hasScope(p.scopes, SCOPE.expensesRead),
});

// A filing: to ifta:read, and to the one who recorded it with ifta:write
// alone. Correcting someone else's shows such a caller nothing of it.
export const presentFiling = (p: SignedIn, row: FilingRow) =>
  mayReadIfta(p) || (hasScope(p.scopes, SCOPE.iftaWrite) && row.filedBy === p.principalId)
    ? {
        id: row.id,
        quarter: row.quarter,
        version: row.version,
        filedOn: row.filedOn,
        confirmation: row.confirmation,
        amountPaid: row.amountPaid === null ? null : Number(row.amountPaid),
        notes: row.notes,
        keepUntil: row.keepUntil,
        filedBy: row.filedBy,
        createdAt: row.createdAt.toISOString(),
        figures: presentFigures(p, row.figures),
      }
    : null;

export const presentCarrierCheck = (p: SignedIn, rows: CarrierCheck[]) => {
  if (!mayReadIfta(p)) return [];
  const charges = hasScope(p.scopes, SCOPE.expensesRead);
  return rows.map((r) => ({
    ...r,
    figures: presentFigures(p, r.figures),
    charges: charges ? r.charges : [],
  }));
};

const visible = (p: Principal) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.iftaRead);
registerEventVisibility(IFTA_PROFILE_KIND, visible);
registerEventVisibility(IFTA_SHEET_KIND, visible);
registerEventVisibility(IFTA_RETURN_KIND, visible);
registerChangeView<ProfileView>(IFTA_PROFILE_KIND, {
  view: (row) => ({
    baseJurisdiction: row.baseJurisdiction,
    licenseRecordId: row.licenseRecordId,
    notes: row.notes,
  }),
  mask: (p) => (visible(p) ? new Set(["baseJurisdiction", "licenseRecordId", "notes"]) : new Set()),
});
registerChangeView<SheetView>(IFTA_SHEET_KIND, {
  view: (row) => sheetViewOf(row) as unknown as Record<string, unknown>,
  mask: (p) => (visible(p) ? (SHEET_ALL as ReadonlySet<string>) : new Set()),
});
registerChangeView<FilingRow>(IFTA_RETURN_KIND, {
  view: (row) => ({
    confirmation: row.confirmation,
    amountPaid: n(row.amountPaid),
    notes: row.notes,
  }),
  mask: (p) => (visible(p) ? new Set(["confirmation", "amountPaid", "notes"]) : new Set()),
});
