import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { countsAs } from "../perDiem/amounts.js";
import { AWAY_DAY_KIND, type AwayDayRow } from "../perDiem/store.js";
import { PER_DIEM_TERMS_KIND, type TermsFields } from "../perDiem/terms.js";

// Who sees per diem. The terms are pay rates: pay:read reads them and
// pay:write sets them. A driver's days away go with their statements:
// driver-settlements:read reads everyone's, :self the caller's own, whole, for
// they say nothing of a driver that the driver doesn't know.

registerEventVisibility(
  PER_DIEM_TERMS_KIND,
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.payRead),
);
registerEventVisibility(
  AWAY_DAY_KIND,
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.driverSettlementsRead),
);
const TERMS_FIELDS: ReadonlySet<string> = new Set([
  "method",
  "dailyAmount",
  "amountPerMile",
  "leavingShare",
  "returningShare",
  "funding",
  "wagePercent",
  "driversChoose",
  "joined",
  "startsOn",
  "homeMiles",
  "homeFacilityId",
] satisfies Array<keyof TermsFields>);
registerChangeView<TermsFields>(PER_DIEM_TERMS_KIND, { view: (t) => ({ ...t }), mask: () => TERMS_FIELDS });

export const awayDayViewOf = (r: AwayDayRow) => ({
  day: r.day,
  counts: countsAs(r),
  found: r.found,
  needsReview: r.unclear && r.correction === null,
  awayFrom: r.awayFrom.toISOString(),
  awayTo: r.awayTo.toISOString(),
  place: r.place,
  jurisdiction: r.jurisdiction,
  tripId: r.tripId,
  correction:
    r.correction && r.correctionReason && r.correctedBy && r.correctedAt
      ? {
          counts: r.correction,
          reason: r.correctionReason,
          by: r.correctedBy,
          at: r.correctedAt.toISOString(),
        }
      : null,
  settlementId: r.settlementId,
});
