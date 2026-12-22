import { isRuleKey, ruleDef } from "../accounting/chart.js";
import type { CloseRow } from "../accounting/close.js";
import type { BookRow, LineRow } from "../accounting/post.js";
import type { AccountRow, EntryRecord, ExportRow, RuleRow } from "../accounting/store.js";
import { ACCOUNT_KIND, BOOK_KIND, ENTRY_KIND } from "../accounting/store.js";
import type { Principal } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { cents } from "../loads/store.js";

// Who may see the books (AC15). accounting:read reads all of them, driver pay
// and customer balances included; accounting:write keeps them. There is no
// narrower view: a set of books with lines left out would not balance.

const bookFields = (row: BookRow) => ({
  startsOn: row.startsOn,
  fiscalYearStartMonth: row.fiscalYearStartMonth,
  basis: row.basis,
  accrueRevenue: row.accrueRevenue,
  accrueDriverPay: row.accrueDriverPay,
});

export const presentBook = (row: BookRow) => ({
  ...bookFields(row),
  closedThrough: row.closedThrough,
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const accountFields = (row: AccountRow) => ({
  number: row.number,
  name: row.name,
  type: row.type,
  description: row.description,
  archived: row.archivedAt !== null,
});

export const presentAccount = (row: AccountRow) => ({
  id: row.id,
  ...accountFields(row),
  controlledBy: row.control,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export const presentRule = (row: RuleRow, first: string) => ({
  key: row.key,
  label: isRuleKey(row.key) ? ruleDef(row.key).label : row.key,
  fixed: isRuleKey(row.key) && ruleDef(row.key).control === true,
  // Null: from the beginning.
  from: row.effectiveFrom === first ? null : row.effectiveFrom,
  accountId: row.accountId,
});

const presentLine = (l: LineRow) => {
  const n = cents(l.amount);
  return {
    accountId: l.accountId,
    debit: n > 0 ? n / 100 : 0,
    credit: n < 0 ? -n / 100 : 0,
    basis: l.basis,
    rule: l.ruleKey,
    description: l.description,
    customerId: l.customerId,
    driverId: l.driverId,
    truckId: l.truckId,
    trailerId: l.trailerId,
    tripId: l.tripId,
    loadId: l.loadId,
    factorId: l.factorId,
    vendorId: l.vendorId,
  };
};

export const presentEntry = (row: EntryRecord) => ({
  id: row.id,
  number: row.number,
  kind: row.kind,
  entryOn: row.entryOn,
  belongsOn: row.belongsOn,
  memo: row.memo,
  source: row.sourceKind && row.sourceId ? { kind: row.sourceKind, id: row.sourceId } : null,
  reversesId: row.reversesId,
  reversedById: row.reversedById,
  lines: row.lines.map(presentLine),
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString(),
});

export const presentClose = (row: CloseRow) => ({
  id: row.id,
  through: row.through,
  note: row.note,
  closedBy: row.closedBy,
  closedAt: row.closedAt.toISOString(),
  reopened:
    row.reopenedAt && row.reopenedBy && row.reopenReason
      ? { reason: row.reopenReason, at: row.reopenedAt.toISOString(), by: row.reopenedBy }
      : null,
});

export const presentExport = (row: ExportRow) => ({
  id: row.id,
  number: row.number,
  through: row.through,
  basis: row.basis,
  entryCount: row.entryCount,
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString(),
});

const visible = (p: Principal) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.accountingRead);
for (const kind of [BOOK_KIND, ACCOUNT_KIND, ENTRY_KIND]) registerEventVisibility(kind, visible);
const maskOf = (names: string[]) => (p: Principal) => (visible(p) ? new Set(names) : new Set<string>());
registerChangeView<BookRow>(BOOK_KIND, {
  view: bookFields,
  mask: maskOf(["startsOn", "fiscalYearStartMonth", "basis", "accrueRevenue", "accrueDriverPay"]),
});
registerChangeView<AccountRow>(ACCOUNT_KIND, {
  view: accountFields,
  mask: maskOf(["number", "name", "type", "description", "archived"]),
});
