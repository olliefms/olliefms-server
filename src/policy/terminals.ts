import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import type { terminal } from "../db/schema/index.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { type PayRates, payRatesOf } from "../pay/rates.js";
import { fields, internal, present } from "./present.js";
import { scopeMask } from "./scopeMask.js";

// Who may see and change terminals, and what of a terminal is shown. Every
// field but the pay rates is shown to a caller who may read terminals; the
// pay rates need pay:read. terminals:write answers with the terminal it
// changed, masked the same way.

type TerminalRow = typeof terminal.$inferSelect;

export type TerminalView = {
  id: string;
  name: string;
  facilityId: string | null;
  timezone: string;
  notes: string | null;
  payRates: PayRates;
  paySchedule: { frequency: string; anchor: string | null; payDayOffsetDays: number } | null;
  isDefault: boolean;
  archived: boolean;
  archivedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const BASE = fields<TerminalView>()(
  "id",
  "name",
  "facilityId",
  "timezone",
  "notes",
  "paySchedule",
  "isDefault",
  "archived",
  "archivedAt",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const PAY = fields<TerminalView>()("payRates");
const NOTHING = fields<TerminalView>()();

export const terminalFieldMask = (p: SignedIn) =>
  covers(p.scopes, SCOPE.terminalsRead) || covers(p.scopes, SCOPE.terminalsWrite)
    ? scopeMask(p.scopes, BASE, [{ scope: SCOPE.payRead, fields: PAY }])
    : NOTHING;

// Terminals have no :self form: a caller reaches all of them or none.
export const terminalReach = (p: SignedIn) => reachOf(p, SCOPE.terminalsRead);
export const canReadTerminal = (p: SignedIn) =>
  inReach(terminalReach(p), { driverProfileIds: [], truckId: null });

function viewOf(row: TerminalRow): TerminalView {
  return {
    id: row.id,
    name: row.name,
    facilityId: row.facilityId,
    timezone: row.timezone,
    notes: row.notes,
    payRates: payRatesOf(row),
    paySchedule:
      row.payFrequency === null
        ? null
        : {
            frequency: row.payFrequency,
            anchor: row.payPeriodAnchor,
            payDayOffsetDays: row.payDayOffsetDays ?? 0,
          },
    isDefault: row.isDefault,
    archived: row.archivedAt !== null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const presentTerminal = (p: SignedIn, row: TerminalRow) =>
  present(internal(viewOf(row)), terminalFieldMask(p));

// A terminal's events go to whoever may read terminals, with old and new
// values masked like the terminal (pay rates need pay:read).
registerEventVisibility("terminal", (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.terminalsRead));
registerChangeView<TerminalRow>("terminal", { view: viewOf, mask: (p) => terminalFieldMask(p as SignedIn) });
