import {
  BONUS_AWARD_KIND,
  BONUS_EXCUSE_KIND,
  DRIVER_REFERRAL_KIND,
  type NamedAward,
  type Referral,
} from "../bonuses/awards.js";
import { BONUS_PROGRAM_KIND, nextRules, type Program, rulesNow } from "../bonuses/programs.js";
import { type AwardRow, computedOf } from "../bonuses/results.js";
import type { BonusResult } from "../bonuses/rules.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";

// Who sees bonuses. Programs are read with driver-settlements:read and set
// with pay:write, as pay rates are; what they come to and what was decided go
// with driver pay. With driver-settlements:read:self a driver sees the
// programs they can earn from, their own progress and their own bonuses.

for (const kind of [BONUS_PROGRAM_KIND, BONUS_AWARD_KIND, BONUS_EXCUSE_KIND])
  registerEventVisibility(
    kind,
    (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.driverSettlementsRead),
  );
registerEventVisibility(
  DRIVER_REFERRAL_KIND,
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.driversRead),
);

const PROGRAM_FIELDS: ReadonlySet<string> = new Set(["name", "category", "description", "endsOn", "rules"]);
registerChangeView<Program>(BONUS_PROGRAM_KIND, {
  // The rules as they were last set, whenever they begin.
  view: (p) => ({
    name: p.name,
    category: p.category,
    description: p.description,
    endsOn: p.endsOn,
    rules: p.versions.at(-1)?.rules ?? null,
  }),
  mask: () => PROGRAM_FIELDS,
});
const AWARD_FIELDS: ReadonlySet<string> = new Set(["computed"]);
registerChangeView<AwardRow>(BONUS_AWARD_KIND, {
  view: (a) => ({ computed: computedOf(a) }),
  mask: () => AWARD_FIELDS,
});
const REFERRAL_FIELDS: ReadonlySet<string> = new Set(["referredBy"]);
registerChangeView<Referral>(DRIVER_REFERRAL_KIND, { view: (r) => ({ ...r }), mask: () => REFERRAL_FIELDS });

export const programViewOf = (p: Program, day: string) => {
  const next = nextRules(p, day);
  return {
    id: p.id,
    name: p.name,
    category: p.category,
    description: p.description,
    period: p.period,
    startsOn: p.startsOn,
    endsOn: p.endsOn,
    status:
      p.startsOn > day
        ? ("upcoming" as const)
        : p.endsOn && p.endsOn < day
          ? ("ended" as const)
          : ("running" as const),
    rules: rulesNow(p, day),
    next: next ? { from: next.effectiveFrom, rules: next.rules } : null,
    createdBy: p.createdBy,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
};

export const awardViewOf = (a: AwardRow) => ({
  id: a.id,
  programId: a.programId,
  driverId: a.driverId,
  key: a.key,
  from: a.fromDay,
  to: a.toDay,
  decision: a.decision,
  computed: computedOf(a),
  amount: Number(a.amount),
  reason: a.reason,
  adjustmentId: a.adjustmentId,
  decidedBy: a.decidedBy,
  decidedAt: a.decidedAt.toISOString(),
  undone:
    a.undoneAt && a.undoneBy && a.undoReason
      ? { reason: a.undoReason, at: a.undoneAt.toISOString(), by: a.undoneBy }
      : null,
});
// What was added to results later is missing from those stored before.
const wholeResult = (r: BonusResult): BonusResult => ({
  ...r,
  cut: r.cut ?? null,
  musts: r.musts.map((m) => ({ ...m, days: m.days ?? null, clearOn: m.clearOn ?? null })),
  measured: r.measured.map((m) => ({ ...m, days: m.days ?? null })),
});
export const namedAwardViewOf = (a: NamedAward, settledOn: { id: string; number: string | null } | null) => ({
  ...awardViewOf(a),
  programName: a.programName,
  driverName: a.driverName,
  result: wholeResult(a.result),
  settledOn,
});
