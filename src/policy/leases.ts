import type { SignedIn } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { CarrierDetails } from "../customers/carrier.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { LEASE_KIND, type LeaseRecord, type LeaseTruck } from "../leases/store.js";
import { fields, internal, present } from "./present.js";

// Who may see and change leases to carriers: whoever may the permits that come
// with one (compliance:read, compliance:write). The carrier's business details
// are part of the lease and need no customers:read. What the agreement pays is
// in the document alone, which asks for rates:read (src/policy/documents.ts).

export type LeaseView = {
  id: string;
  carrier: CarrierDetails;
  number: string | null;
  startsOn: string;
  endsOn: string | null;
  status: string;
  trucks: LeaseTruck[];
  agreementInCab: boolean;
  notes: string | null;
  documentIds: string[];
  archived: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const ALL = fields<LeaseView>()(
  "id",
  "carrier",
  "number",
  "startsOn",
  "endsOn",
  "status",
  "trucks",
  "agreementInCab",
  "notes",
  "documentIds",
  "archived",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const NOTHING = fields<LeaseView>()();

// A writer is answered with the lease it wrote. The routes that read ask for compliance:read.
const mask = (p: SignedIn) =>
  hasScope(p.scopes, SCOPE.complianceRead) || hasScope(p.scopes, SCOPE.complianceWrite) ? ALL : NOTHING;

const viewOf = (row: LeaseRecord): LeaseView => ({
  id: row.id,
  carrier: row.carrier,
  number: row.number,
  startsOn: row.startsOn,
  endsOn: row.endsOn,
  status: row.status,
  trucks: row.trucks,
  agreementInCab: row.agreementInCab,
  notes: row.notes,
  documentIds: row.documentIds,
  archived: row.archivedAt !== null,
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export const presentLease = (p: SignedIn, row: LeaseRecord) => present(internal(viewOf(row)), mask(p));

registerEventVisibility(
  LEASE_KIND,
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.complianceRead),
);
registerChangeView<LeaseRecord>(LEASE_KIND, { view: viewOf, mask: (p) => mask(p as SignedIn) });
