import { COMPLIANCE_KIND, type ComplianceRecordView } from "../compliance/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { fields, internal, present } from "./present.js";
import type { FieldSet } from "./types.js";

// Who may see and change permits, filings and insurance (decision PI14).
// - compliance:read reads every record, its coverages and what it cost to
//   hold (the premium): a safety manager works with all of it.
// - compliance:write creates, changes, renews and archives them, and is
//   answered with the record it wrote. The reads ask for compliance:read.
// Drivers and truck devices read their own permit book through /v1/me
// (PR 3), never these routes.

export type ComplianceView = {
  id: string;
  kind: string;
  type: string;
  name: string | null;
  label: string;
  number: string | null;
  issuer: string | null;
  jurisdictions: string[];
  holder: { kind: string; id: string | null; label: string };
  tripId: string | null;
  validFrom: string | null;
  expiresOn: string | null;
  status: string;
  carryInCab: boolean;
  enforcement: string;
  renewedFromId: string | null;
  renewedById: string | null;
  insurance: {
    namedInsured: string | null;
    agentName: string | null;
    agentEmail: string | null;
    agentPhone: string | null;
    premium: number | null;
    fmcsaFiling: boolean | null;
    schedulesUnits: boolean;
    schedulesDrivers: boolean;
    coverages: ComplianceRecordView["coverages"];
  } | null;
  notes: string | null;
  documentIds: string[];
  archived: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const ALL = fields<ComplianceView>()(
  "id",
  "kind",
  "type",
  "name",
  "label",
  "number",
  "issuer",
  "jurisdictions",
  "holder",
  "tripId",
  "validFrom",
  "expiresOn",
  "status",
  "carryInCab",
  "enforcement",
  "renewedFromId",
  "renewedById",
  "insurance",
  "notes",
  "documentIds",
  "archived",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const NOTHING = fields<ComplianceView>()();

export const complianceFieldMask = (p: SignedIn): FieldSet<ComplianceView> =>
  hasScope(p.scopes, SCOPE.complianceRead) || hasScope(p.scopes, SCOPE.complianceWrite) ? ALL : NOTHING;

function viewOf(row: ComplianceRecordView): ComplianceView {
  return {
    id: row.id,
    kind: row.kind,
    type: row.type,
    name: row.name,
    label: row.label,
    number: row.number,
    issuer: row.issuer,
    jurisdictions: row.jurisdictions,
    holder: row.holder,
    tripId: row.tripId,
    validFrom: row.validFrom,
    expiresOn: row.expiresOn,
    status: row.status,
    carryInCab: row.carryInCab,
    enforcement: row.enforcement,
    renewedFromId: row.renewedFromId,
    renewedById: row.renewedById,
    insurance:
      row.kind === "insurance"
        ? {
            namedInsured: row.namedInsured,
            agentName: row.agentName,
            agentEmail: row.agentEmail,
            agentPhone: row.agentPhone,
            premium: row.premium === null ? null : Number(row.premium),
            fmcsaFiling: row.fmcsaFiling,
            schedulesUnits: row.schedulesUnits,
            schedulesDrivers: row.schedulesDrivers,
            coverages: row.coverages,
          }
        : null,
    notes: row.notes,
    documentIds: row.documentIds,
    archived: row.archivedAt !== null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const presentCompliance = (p: SignedIn, row: ComplianceRecordView) =>
  present(internal(viewOf(row)), complianceFieldMask(p));

registerEventVisibility(
  COMPLIANCE_KIND,
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.complianceRead),
);
registerChangeView<ComplianceRecordView>(COMPLIANCE_KIND, {
  view: viewOf,
  mask: (p) => complianceFieldMask(p as SignedIn),
  names: {
    premium: ["insurance"],
    namedInsured: ["insurance"],
    agentName: ["insurance"],
    agentEmail: ["insurance"],
    agentPhone: ["insurance"],
    fmcsaFiling: ["insurance"],
    schedulesUnits: ["insurance"],
    schedulesDrivers: ["insurance"],
    coverages: ["insurance"],
    truckId: ["holder"],
    trailerId: ["holder"],
    driverId: ["holder"],
    carrierId: ["holder"],
  },
});
