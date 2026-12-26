import type { SignedIn } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { type PayRates, payRatesOf } from "../pay/rates.js";
import { type PayPlanRow, scheduleIn } from "../payPlans/resolve.js";
import { PAY_PLAN_KIND, type PayPlanWithUse } from "../payPlans/store.js";
import { fields, internal, present } from "./present.js";
import { scopeMask } from "./scopeMask.js";

// Who may see pay plans: whoever may see pay rates. pay:write answers with the
// plan it changed, without its rates for one who may not read them.

export type PayPlanView = {
  id: string;
  name: string;
  notes: string | null;
  isDefault: boolean;
  payRates: PayRates;
  paySchedule: { frequency: string; anchor: string | null; payDayOffsetDays: number } | null;
  hasPerDiem: boolean;
  hasMinimumPay: boolean;
  drivers: number;
  fleets: number;
  archived: boolean;
  archivedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const BASE = fields<PayPlanView>()(
  "id",
  "name",
  "notes",
  "isDefault",
  "paySchedule",
  "hasPerDiem",
  "hasMinimumPay",
  "drivers",
  "fleets",
  "archived",
  "archivedAt",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const PAY = fields<PayPlanView>()("payRates");

function viewOf(row: PayPlanRow & Partial<PayPlanWithUse>): PayPlanView {
  const schedule = scheduleIn(row);
  return {
    id: row.id,
    name: row.name,
    notes: row.notes,
    isDefault: row.isDefault,
    payRates: payRatesOf(row),
    paySchedule: schedule && {
      frequency: schedule.frequency,
      anchor: schedule.anchor ?? null,
      payDayOffsetDays: schedule.payDayOffsetDays,
    },
    hasPerDiem: row.perDiem !== null,
    hasMinimumPay: row.minimumPay !== null,
    drivers: row.drivers ?? 0,
    fleets: row.fleets ?? 0,
    archived: row.archivedAt !== null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const mask = (p: SignedIn) => scopeMask(p.scopes, BASE, [{ scope: SCOPE.payRead, fields: PAY }]);

export const presentPayPlan = (p: SignedIn, row: PayPlanWithUse) => present(internal(viewOf(row)), mask(p));

registerEventVisibility(PAY_PLAN_KIND, (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.payRead));
registerChangeView<PayPlanRow>(PAY_PLAN_KIND, { view: viewOf, mask: (p) => mask(p as SignedIn) });
