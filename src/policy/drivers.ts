import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import type { DriverClassification } from "../db/schema/index.js";
import {
  type EmergencyContact,
  emergencyContactOf,
  type MailingAddress,
  mailingAddressOf,
} from "../drivers/contact.js";
import type { DriverWithSeat } from "../drivers/store.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { type PayRates, payRatesOf } from "../pay/rates.js";
import { fields, internal, present } from "./present.js";
import { scopeMask } from "./scopeMask.js";

// Who may see and change drivers, and what of a driver is shown. A caller who
// may read drivers sees every field but the pay rates, which need pay:read,
// and the identity details (date of birth, licence number), which need
// compliance:read. A driver sees their own identity details.
// drivers:write answers with the driver it changed, masked the same way.

export type DriverView = {
  id: string;
  name: string;
  principalId: string | null;
  terminalId: string | null;
  fleetId: string | null;
  truckId: string | null;
  phone: string | null;
  email: string | null;
  licenseNumber: string | null;
  licenseState: string | null;
  licenseExpiresOn: string | null;
  cdlClass: string | null;
  cdlEndorsements: string[];
  medicalCardExpiresOn: string | null;
  classification: DriverClassification;
  hiredOn: string | null;
  terminatedOn: string | null;
  dateOfBirth: string | null;
  notes: string | null;
  hasPet: boolean | null;
  smokes: boolean | null;
  emergencyContact: EmergencyContact | null;
  mailingAddress: MailingAddress | null;
  declaredAt: string | null;
  payRates: PayRates;
  payPlanId: string | null;
  settlesThroughDriverId: string | null;
  archived: boolean;
  archivedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const BASE = fields<DriverView>()(
  "id",
  "name",
  "principalId",
  "terminalId",
  "fleetId",
  "truckId",
  "phone",
  "email",
  "licenseState",
  "licenseExpiresOn",
  "cdlClass",
  "cdlEndorsements",
  "medicalCardExpiresOn",
  "classification",
  "hiredOn",
  "terminatedOn",
  "notes",
  "hasPet",
  "smokes",
  "emergencyContact",
  "mailingAddress",
  "declaredAt",
  "archived",
  "archivedAt",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const PAY = fields<DriverView>()("payRates", "payPlanId", "settlesThroughDriverId");
const IDENTITY = fields<DriverView>()("licenseNumber", "dateOfBirth");
const NOTHING = fields<DriverView>()();

export const driverFieldMask = (p: SignedIn) =>
  covers(p.scopes, SCOPE.driversRead) || covers(p.scopes, SCOPE.driversWrite)
    ? scopeMask(p.scopes, BASE, [
        { scope: SCOPE.payRead, fields: PAY },
        { scope: SCOPE.complianceRead, fields: IDENTITY },
      ])
    : NOTHING;

// drivers:read has no :self form: a caller reaches every driver or none. A
// driver sees their own profile through GET /v1/me.
export const driverReach = (p: SignedIn) => reachOf(p, SCOPE.driversRead);
export const canReadDriver = (p: SignedIn) =>
  inReach(driverReach(p), { driverProfileIds: [], truckId: null });

function viewOf(row: DriverWithSeat): DriverView {
  return {
    id: row.id,
    name: row.name,
    principalId: row.principalId,
    terminalId: row.terminalId,
    fleetId: row.fleetId,
    truckId: row.truckId,
    phone: row.phone,
    email: row.email,
    licenseNumber: row.licenseNumber,
    licenseState: row.licenseState,
    licenseExpiresOn: row.licenseExpiresOn,
    cdlClass: row.cdlClass,
    cdlEndorsements: row.cdlEndorsements,
    medicalCardExpiresOn: row.medicalCardExpiresOn,
    classification: row.classification as DriverClassification,
    hiredOn: row.hiredOn,
    terminatedOn: row.terminatedOn,
    dateOfBirth: row.dateOfBirth,
    notes: row.notes,
    hasPet: row.hasPet,
    smokes: row.smokes,
    emergencyContact: emergencyContactOf(row),
    mailingAddress: mailingAddressOf(row),
    declaredAt: row.declaredAt?.toISOString() ?? null,
    payRates: payRatesOf(row),
    payPlanId: row.payPlanId,
    settlesThroughDriverId: row.settlesThroughDriverId,
    archived: row.archivedAt !== null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const presentDriver = (p: SignedIn, row: DriverWithSeat) =>
  present(internal(viewOf(row)), driverFieldMask(p));

// A driver's own profile, at /v1/me/driver: every field but the pay rates,
// which still need pay:read. Their own identity details are shown.
export const presentOwnDriver = (p: SignedIn, row: DriverWithSeat) =>
  present(
    internal(viewOf(row)),
    new Set([...scopeMask(p.scopes, BASE, [{ scope: SCOPE.payRead, fields: PAY }]), ...IDENTITY]),
  );

// A driver's events go to whoever may read drivers. Their payloads carry old
// and new values (src/events/changes.ts), masked like the driver, so pay rates
// still need pay:read.
registerEventVisibility(DRIVER_KIND, (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.driversRead));
registerChangeView<DriverWithSeat>(DRIVER_KIND, {
  view: viewOf,
  mask: (p) => driverFieldMask(p as SignedIn),
});
