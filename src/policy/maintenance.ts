import type { SignedIn } from "../core/auth/principal.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { DEFECT_KIND, type DefectRecord } from "../maintenance/defects.js";
import { PROGRAM_KIND, type ProgramRecord } from "../maintenance/programs.js";
import { MAINTENANCE_KIND, type MaintenanceRecordView } from "../maintenance/store.js";
import { fields, internal, present } from "./present.js";
import { scopeMask } from "./scopeMask.js";
import type { FieldSet } from "./types.js";

// Who may see and change maintenance (decision MA8).
// - maintenance:read reads every record, program and what is due.
// - maintenance:write creates, works, completes, cancels and reopens records
//   and manages programs. Putting a unit out of service through a record
//   needs nothing more: the record is the reason.
// - maintenance:delete deletes a record entered by mistake.
// - What a record cost (its expenses) needs expenses:read too: the money is
//   on the expenses (MA3), and whoever cannot read them does not see it here.

export const mayReadMaintenance = (p: SignedIn) => hasScope(p.scopes, SCOPE.maintenanceRead);
export const mayReadCosts = (p: SignedIn) =>
  hasScope(p.scopes, SCOPE.maintenanceRead) && hasScope(p.scopes, SCOPE.expensesRead);

export type MaintenanceView = {
  id: string;
  truckId: string | null;
  trailerId: string | null;
  unitNumber: string;
  category: string;
  systemCode: string | null;
  description: string;
  notes: string | null;
  status: string;
  serviceId: string | null;
  vendor: string | null;
  facilityId: string | null;
  workOrderRef: string | null;
  odometer: number | null;
  engineHours: number | null;
  scheduledFor: string | null;
  startedAt: string | null;
  completed: { on: string; by: string } | null;
  cancelled: { at: string; by: string; reason: string } | null;
  annualInspection: boolean;
  outOfService: boolean;
  documentIds: string[];
  defectIds: string[];
  costs: { approved: number; submitted: number; expenseIds: string[] };
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const BASE = fields<MaintenanceView>()(
  "id",
  "truckId",
  "trailerId",
  "unitNumber",
  "category",
  "systemCode",
  "description",
  "notes",
  "status",
  "serviceId",
  "vendor",
  "facilityId",
  "workOrderRef",
  "odometer",
  "engineHours",
  "scheduledFor",
  "startedAt",
  "completed",
  "cancelled",
  "annualInspection",
  "outOfService",
  "documentIds",
  "defectIds",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const COSTS = fields<MaintenanceView>()("costs");
const NOTHING = fields<MaintenanceView>()();

export function maintenanceFieldMask(p: SignedIn): FieldSet<MaintenanceView> {
  if (!mayReadMaintenance(p)) return NOTHING;
  return scopeMask(p.scopes, BASE, [{ scope: SCOPE.expensesRead, fields: COSTS }]);
}

const num = (v: string | null) => (v === null ? null : Number(v));

function viewOf(row: MaintenanceRecordView): MaintenanceView {
  return {
    id: row.id,
    truckId: row.truckId,
    trailerId: row.trailerId,
    unitNumber: row.unitNumber,
    category: row.category,
    systemCode: row.systemCode,
    description: row.description,
    notes: row.notes,
    status: row.status,
    serviceId: row.serviceId,
    vendor: row.vendor,
    facilityId: row.facilityId,
    workOrderRef: row.workOrderRef,
    odometer: row.odometer,
    engineHours: num(row.engineHours),
    scheduledFor: row.scheduledFor,
    startedAt: row.startedAt?.toISOString() ?? null,
    completed: row.completedOn && row.completedBy ? { on: row.completedOn, by: row.completedBy } : null,
    cancelled:
      row.cancelledAt && row.cancelledBy && row.cancelReason
        ? { at: row.cancelledAt.toISOString(), by: row.cancelledBy, reason: row.cancelReason }
        : null,
    annualInspection: row.annualInspection,
    outOfService: row.outOfServiceSetAt !== null,
    documentIds: row.documentIds,
    defectIds: row.defectIds,
    costs: row.costs,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const presentMaintenance = (p: SignedIn, row: MaintenanceRecordView) =>
  present(internal(viewOf(row)), maintenanceFieldMask(p));

export type ProgramView = {
  id: string;
  name: string;
  appliesTo: string;
  notes: string | null;
  archived: boolean;
  services: Array<{
    id: string;
    name: string;
    category: string;
    everyMiles: number | null;
    everyEngineHours: number | null;
    everyDays: number | null;
  }>;
  units: ProgramRecord["units"];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const PROGRAM = fields<ProgramView>()(
  "id",
  "name",
  "appliesTo",
  "notes",
  "archived",
  "services",
  "units",
  "createdBy",
  "createdAt",
  "updatedAt",
);

function programViewOf(row: ProgramRecord): ProgramView {
  return {
    id: row.id,
    name: row.name,
    appliesTo: row.appliesTo,
    notes: row.notes,
    archived: row.archivedAt !== null,
    services: row.services.map((s) => ({
      id: s.id,
      name: s.name,
      category: s.category,
      everyMiles: s.everyMiles,
      everyEngineHours: s.everyEngineHours,
      everyDays: s.everyDays,
    })),
    units: row.units,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const programFieldMask = (p: SignedIn): FieldSet<ProgramView> =>
  mayReadMaintenance(p) ? PROGRAM : fields<ProgramView>()();

export const presentProgram = (p: SignedIn, row: ProgramRecord) =>
  present(internal(programViewOf(row)), programFieldMask(p));

// Maintenance events go to maintenance:read holders; costs in them are masked
// like the record's.
const readsMaintenance = (p: Parameters<Parameters<typeof registerEventVisibility>[1]>[0]) =>
  p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.maintenanceRead);
registerEventVisibility(MAINTENANCE_KIND, readsMaintenance);
registerEventVisibility(PROGRAM_KIND, readsMaintenance);
registerChangeView<MaintenanceRecordView>(MAINTENANCE_KIND, {
  view: viewOf,
  mask: (p) => maintenanceFieldMask(p as SignedIn),
});
registerChangeView<ProgramRecord>(PROGRAM_KIND, {
  view: programViewOf,
  mask: (p) => programFieldMask(p as SignedIn),
});

// Defects (MA6). maintenance:read reads every defect; maintenance:read:self
// (drivers, truck devices) those on equipment it drives now, through
// /v1/me/equipment and /v1/me/defects/{id}. Reporting needs
// maintenance:write:self on own equipment, or maintenance:write on any unit.

export const mayReadOwnDefects = (p: SignedIn) => covers(p.scopes, SCOPE.maintenanceReadSelf);
export const mayReportOnAnyUnit = (p: SignedIn) => hasScope(p.scopes, SCOPE.maintenanceWrite);

export type DefectView = {
  id: string;
  truckId: string | null;
  trailerId: string | null;
  unitNumber: string;
  category: string;
  description: string;
  unsafe: boolean;
  odometer: number | null;
  status: string;
  reportedAt: string;
  reportedBy: string;
  reportedByDriverIds: string[];
  maintenanceId: string | null;
  resolved: { at: string; by: string; resolution: string; note: string | null } | null;
  outOfService: boolean;
  documentIds: string[];
  acknowledgements: Array<{ principalId: string; driverId: string | null; at: string }>;
  inspectionIds: string[];
  repeatOfId: string | null;
  createdAt: string;
  updatedAt: string;
};

const DEFECT = fields<DefectView>()(
  "id",
  "truckId",
  "trailerId",
  "unitNumber",
  "category",
  "description",
  "unsafe",
  "odometer",
  "status",
  "reportedAt",
  "reportedBy",
  "reportedByDriverIds",
  "maintenanceId",
  "resolved",
  "outOfService",
  "documentIds",
  "acknowledgements",
  "inspectionIds",
  "repeatOfId",
  "createdAt",
  "updatedAt",
);

function defectViewOf(row: DefectRecord): DefectView {
  return {
    id: row.id,
    truckId: row.truckId,
    trailerId: row.trailerId,
    unitNumber: row.unitNumber,
    category: row.category,
    description: row.description,
    unsafe: row.unsafe,
    odometer: row.odometer,
    status: row.status,
    reportedAt: row.reportedAt.toISOString(),
    reportedBy: row.reportedBy,
    reportedByDriverIds: row.reportedByDriverIds,
    maintenanceId: row.maintenanceId,
    resolved:
      row.resolvedAt && row.resolvedBy && row.resolution
        ? {
            at: row.resolvedAt.toISOString(),
            by: row.resolvedBy,
            resolution: row.resolution,
            note: row.resolutionNote,
          }
        : null,
    outOfService: row.outOfServiceSetAt !== null,
    documentIds: row.documentIds,
    acknowledgements: row.acknowledgements.map((a) => ({
      principalId: a.principalId,
      driverId: a.driverId,
      at: a.at.toISOString(),
    })),
    inspectionIds: row.inspectionIds,
    repeatOfId: row.repeatOfId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const defectFieldMask = (p: SignedIn): FieldSet<DefectView> =>
  covers(p.scopes, SCOPE.maintenanceReadSelf) ? DEFECT : fields<DefectView>()();

export const presentDefect = (p: SignedIn, row: DefectRecord) =>
  present(internal(defectViewOf(row)), defectFieldMask(p));

registerEventVisibility(DEFECT_KIND, readsMaintenance);
registerChangeView<DefectRecord>(DEFECT_KIND, {
  view: defectViewOf,
  mask: (p) => defectFieldMask(p as SignedIn),
});
