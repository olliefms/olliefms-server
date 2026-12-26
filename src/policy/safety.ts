import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { DRIVER_MEASURE_KIND, type MeasureRow, SAFETY_RECORD_KIND, type SafetyRow } from "../safety/store.js";

// Who sees the safety record and the monthly measures: compliance:read reads
// them, compliance:write keeps them. A driver sees what counted towards their
// own bonuses with those (src/policy/bonuses.ts).

for (const kind of [SAFETY_RECORD_KIND, DRIVER_MEASURE_KIND])
  registerEventVisibility(kind, (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.complianceRead));

export const safetyRecordViewOf = (r: SafetyRow) => ({
  id: r.id,
  driverId: r.driverId,
  kind: r.kind,
  occurredOn: r.occurredOn,
  finding: r.finding,
  level: r.level,
  description: r.description,
  reference: r.reference,
  tripId: r.tripId,
  truckId: r.truckId,
  documentId: r.documentId,
  voided:
    r.voidedAt && r.voidedBy && r.voidReason
      ? { reason: r.voidReason, at: r.voidedAt.toISOString(), by: r.voidedBy }
      : null,
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});
const FIELDS: ReadonlySet<string> = new Set([
  "occurredOn",
  "finding",
  "level",
  "description",
  "reference",
  "tripId",
  "truckId",
  "documentId",
]);
registerChangeView<SafetyRow>(SAFETY_RECORD_KIND, { view: safetyRecordViewOf, mask: () => FIELDS });

export const measureViewOf = (r: MeasureRow) => ({
  driverId: r.driverId,
  measure: r.measure,
  value: Number(r.value),
  updatedBy: r.updatedBy,
  updatedAt: r.updatedAt.toISOString(),
});
