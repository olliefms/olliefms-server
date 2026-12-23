import type { SignedIn } from "../core/auth/principal.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import type { AnsweredItem } from "../db/schema/index.js";
import { registerEventVisibility } from "../events/policy.js";
import { CHECKLIST_KIND } from "../inspections/checklist.js";
import { INSPECTION_KIND, type ReportRecord } from "../inspections/store.js";
import { fields, internal, present } from "./present.js";
import type { FieldSet } from "./types.js";

// Who sees an inspection report (decision IR14). maintenance:read reads every
// one. maintenance:read:self reads those the caller signed (a device: its
// truck's) and those that cover a unit it drives now (ownReport,
// src/inspections/store.ts): the rules have the next driver review the last
// report, so its signature is no secret from them. All see the same fields.

export type InspectionView = {
  id: string;
  submissionId: string;
  kind: string;
  truckId: string;
  truckUnitNumber: string;
  startedAt: string | null;
  inspectedAt: string;
  receivedAt: string;
  odometer: number | null;
  notes: string | null;
  driverIds: string[];
  signature: {
    name: string;
    driverId: string;
    driverName: string;
    principalId: string;
    at: string;
    viaTablet: boolean;
    statement: string;
  };
  units: Array<{
    kind: "truck" | "trailer";
    unitId: string;
    unitNumber: string;
    plate: string | null;
    plateState: string | null;
    condition: "satisfactory" | "defects" | "unsafe";
    items: AnsweredItem[];
    defects: Array<{
      defectId: string;
      itemKey: string | null;
      itemLabel: string | null;
      category: string;
      description: string;
      note: string | null;
      unsafe: boolean;
      seenAgain: boolean;
      status: string;
      certification: {
        resolution: string;
        at: string;
        by: string;
        byName: string | null;
        note: string | null;
        maintenanceId: string | null;
        vendor: string | null;
      } | null;
      documentIds: string[];
    }>;
    reviews: Array<{
      driverId: string;
      name: string;
      at: string;
      viaTablet: boolean;
      certified: boolean;
      uncertifiedDefectIds: string[];
      statement: string;
    }>;
    awaitsReview: boolean;
  }>;
};

const SHOWN = fields<InspectionView>()(
  "id",
  "submissionId",
  "kind",
  "truckId",
  "truckUnitNumber",
  "startedAt",
  "inspectedAt",
  "receivedAt",
  "odometer",
  "notes",
  "driverIds",
  "signature",
  "units",
);

export const inspectionFieldMask = (p: SignedIn): FieldSet<InspectionView> =>
  covers(p.scopes, SCOPE.maintenanceReadSelf) ? SHOWN : fields<InspectionView>()();

function viewOf(row: ReportRecord): InspectionView {
  return {
    id: row.id,
    submissionId: row.submissionId,
    kind: row.kind,
    truckId: row.truckId,
    truckUnitNumber: row.truckUnitNumber,
    startedAt: row.startedAt?.toISOString() ?? null,
    inspectedAt: row.inspectedAt.toISOString(),
    receivedAt: row.createdAt.toISOString(),
    odometer: row.odometer,
    notes: row.notes,
    driverIds: row.driverIds,
    signature: {
      name: row.signedName,
      driverId: row.driverId,
      driverName: row.driverName,
      principalId: row.signedBy,
      at: row.inspectedAt.toISOString(),
      viaTablet: row.viaTablet,
      statement: row.statement,
    },
    units: row.units.map((u) => ({
      kind: u.truckId ? "truck" : "trailer",
      unitId: (u.truckId ?? u.trailerId) as string,
      unitNumber: u.unitNumber,
      plate: u.plate,
      plateState: u.plateState,
      condition: u.defects.some((d) => d.unsafe) ? "unsafe" : u.defects.length ? "defects" : "satisfactory",
      items: u.items,
      defects: u.defects.map((d) => ({
        defectId: d.defectId,
        itemKey: d.itemKey,
        itemLabel: d.itemLabel,
        category: d.defect.category,
        description: d.defect.description,
        note: d.note,
        unsafe: d.unsafe,
        seenAgain: d.seenAgain,
        status: d.defect.status,
        certification:
          d.defect.resolvedAt && d.defect.resolvedBy && d.defect.resolution
            ? {
                resolution: d.defect.resolution,
                at: d.defect.resolvedAt.toISOString(),
                by: d.defect.resolvedBy,
                byName: d.certifiedByName,
                note: d.defect.resolutionNote,
                maintenanceId: d.defect.maintenanceId,
                vendor: d.vendor,
              }
            : null,
        documentIds: d.defect.documentIds,
      })),
      reviews: u.reviews.map((r) => ({
        driverId: r.driverId,
        name: r.signedName,
        at: r.reviewedAt.toISOString(),
        viaTablet: r.viaTablet,
        certified: r.certified,
        uncertifiedDefectIds: r.defects.filter((d) => d.resolution === null).map((d) => d.defectId),
        statement: r.statement,
      })),
      awaitsReview: u.awaitsReview,
    })),
  };
}

export const presentInspection = (p: SignedIn, row: ReportRecord) =>
  present(internal(viewOf(row)), inspectionFieldMask(p));

const readsMaintenance = (p: Parameters<Parameters<typeof registerEventVisibility>[1]>[0]) =>
  p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.maintenanceRead);
registerEventVisibility(INSPECTION_KIND, readsMaintenance);
registerEventVisibility(CHECKLIST_KIND, readsMaintenance);
