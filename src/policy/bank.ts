import {
  BANK_ACCOUNT_KIND,
  BANK_RECONCILIATION_KIND,
  type BankAccountRecord,
  type ImportRow,
  type LineRecord,
  type MatchRecord,
  type ReconciliationRow,
  type Worksheet,
} from "../accounting/bank.js";
import type { Item, Suggestion } from "../accounting/bankSuggest.js";
import type { Principal } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";

// Bank accounts and their statements are part of the books: whoever reads the
// books reads all of them (AC15), nobody else any.

const accountFields = (r: BankAccountRecord) => ({
  kind: r.kind,
  institution: r.institution,
  last4: r.last4,
  archived: r.archivedAt !== null,
});
export const presentBankAccount = (r: BankAccountRecord) => ({
  id: r.id,
  accountId: r.accountId,
  number: r.account.number,
  name: r.account.name,
  ...accountFields(r),
  reconciledThrough: r.reconciledThrough,
  csvFormat: r.csvFormat,
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

export const presentImport = (r: ImportRow) => ({
  id: r.id,
  name: r.name,
  added: r.added,
  known: r.known,
  reconciled: r.reconciled,
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
});

export const presentMatch = (r: MatchRecord) => ({
  id: r.id,
  lineId: r.bankLineId,
  clearedOn: r.clearedOn,
  items: r.items.map((i) => ({ item: i.item, on: i.itemOn, memo: i.memo, amount: Number(i.amount) })),
  entryId: r.entryId,
  reconciliationId: r.reconciliationId,
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
});

type Line = Suggestion["line"];
const lineFields = (r: Line) => ({
  id: r.id,
  importId: r.importId,
  postedOn: r.postedOn,
  amount: Number(r.amount),
  description: r.description,
  reference: r.reference,
});
export const presentBankLine = (r: LineRecord) => ({
  ...lineFields(r),
  status: r.match ? ("matched" as const) : r.ignoredAt ? ("ignored" as const) : ("open" as const),
  match: r.match && presentMatch(r.match),
  ignored:
    r.ignoredAt && r.ignoredBy && r.ignoreReason
      ? { reason: r.ignoreReason, at: r.ignoredAt.toISOString(), by: r.ignoredBy }
      : null,
});

export const presentItem = (i: Item) => ({
  item: i.item,
  on: i.on,
  memo: i.memo,
  source: i.source,
  booked: i.booked / 100,
  cleared: i.cleared / 100,
  left: i.left / 100,
  changedBy: i.changedBy / 100,
});

export const presentSuggestion = (s: Suggestion) => ({
  line: lineFields(s.line),
  items: s.items.map(presentItem),
  because: s.because,
  difference: s.difference,
});

export const presentWorksheet = (w: Worksheet, statementBalance: number | undefined) => ({
  through: w.through,
  bookBalance: w.bookBalance / 100,
  clearedBalance: w.clearedBalance / 100,
  openLines: { count: w.openLines.count, amount: w.openLines.amount / 100 },
  difference:
    statementBalance === undefined ? null : (Math.round(statementBalance * 100) - w.clearedBalance) / 100,
  outstanding: w.outstanding.map(presentItem),
});

export const presentReconciliation = (r: ReconciliationRow) => ({
  id: r.id,
  bankAccountId: r.bankAccountId,
  through: r.through,
  statementBalance: Number(r.statementBalance),
  bookBalance: Number(r.bookBalance),
  note: r.note,
  closedBy: r.closedBy,
  closedAt: r.closedAt.toISOString(),
  reopened:
    r.reopenedAt && r.reopenedBy && r.reopenReason
      ? { reason: r.reopenReason, at: r.reopenedAt.toISOString(), by: r.reopenedBy }
      : null,
});

const visible = (p: Principal) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.accountingRead);
for (const kind of [BANK_ACCOUNT_KIND, BANK_RECONCILIATION_KIND]) registerEventVisibility(kind, visible);
registerChangeView<BankAccountRecord>(BANK_ACCOUNT_KIND, {
  view: accountFields,
  mask: (p) => (visible(p) ? new Set(["kind", "institution", "last4", "archived"]) : new Set<string>()),
});
