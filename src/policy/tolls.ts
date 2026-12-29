import type { Principal } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import type { Booked } from "../tolls/book.js";
import {
  type AccountRecord,
  type ChargeRecord,
  type ImportRow,
  type PaymentRow,
  type TagRecord,
  TOLL_ACCOUNT_KIND,
  TOLL_CHARGE_KIND,
  TOLL_TAG_KIND,
} from "../tolls/store.js";

// Who sees tolls (decision TL12): whoever reads every expense reads all of
// them. A driver (expenses:read:self) reads the charges behind their own
// expenses and those of trucks they drove, without what the office thinks of
// them; accounts, tags, files and totals are the office's.

const accountFields = (r: AccountRecord) => ({
  name: r.name,
  accountNumber: r.accountNumber,
  timezone: r.timezone,
  archived: r.archivedAt !== null,
});
export const presentTollAccount = (r: AccountRecord) => ({
  id: r.id,
  ...accountFields(r),
  charged: r.charged / 100,
  paidIn: r.paidIn / 100,
  balance: (r.paidIn - r.charged) / 100,
  csvFormat: r.csvFormat,
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

const tagFields = (r: TagRecord) => ({
  number: r.number,
  note: r.note,
  vehicles: r.spans.map((s) => ({
    truckId: s.truckId,
    trailerId: s.trailerId,
    from: s.fromAt?.toISOString() ?? null,
    until: s.untilAt?.toISOString() ?? null,
  })),
});
export const presentTollTag = (r: TagRecord) => ({
  id: r.id,
  accountId: r.accountId,
  ...tagFields(r),
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

export const presentTollImport = (r: ImportRow) => ({
  id: r.id,
  accountId: r.accountId,
  name: r.name,
  statementNumber: r.statementNumber,
  statementOn: r.statementOn,
  dueOn: r.dueOn,
  amountDue: r.amountDue === null ? null : Number(r.amountDue),
  documentId: r.documentId,
  total: Number(r.total),
  added: r.added,
  known: r.known,
  changed: r.changed,
  differs: r.differs,
  payments: r.payments,
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
});

export const presentTollPayment = (r: PaymentRow) => ({
  id: r.id,
  accountId: r.accountId,
  importId: r.importId,
  paidOn: r.paidOn,
  amount: Number(r.amount),
  reference: r.reference,
  note: r.note,
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
});

const readsAll = (p: Principal) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.expensesRead);

const chargeFields = (r: ChargeRecord) => ({
  id: r.id,
  accountId: r.accountId,
  importId: r.importId,
  kind: r.kind,
  amount: Number(r.amount),
  occurredOn: r.occurredOn,
  occurredAt: r.occurredAt?.toISOString() ?? null,
  enteredAt: r.enteredAt?.toISOString() ?? null,
  postedOn: r.postedOn,
  agency: r.agency,
  entryPlaza: r.entryPlaza,
  exitPlaza: r.exitPlaza,
  lane: r.lane,
  vehicleClass: r.vehicleClass,
  tagNumber: r.tagNumber,
  plate: r.plate,
  plateState: r.plateState,
  unitNumber: r.unitNumber,
  reference: r.reference,
  lat: r.lat,
  lng: r.lng,
  truckId: r.truckId,
  trailerId: r.trailerId,
  driverId: r.driverId,
  tripId: r.tripId,
  expenseId: r.booked ? r.expenseId : null,
});
const officeFields = (r: ChargeRecord) => ({
  matchedBy: r.matchedBy,
  confirmed: r.confirmed,
  flags: r.flags,
  attached: r.booked && r.attached,
  review: r.review,
  reviewNote: r.reviewNote,
  reviewedBy: r.reviewedBy,
  reviewedAt: r.reviewedAt?.toISOString() ?? null,
});
export const presentTollCharge = (p: Principal, r: ChargeRecord) => ({
  ...chargeFields(r),
  ...(readsAll(p) ? officeFields(r) : {}),
});

export const presentBooked = (b: Booked) => ({
  groups: b.groups.map((g) => ({ ...g, amount: g.amount / 100 })),
  amount: b.groups.reduce((n, g) => n + g.amount, 0) / 100,
  left: b.left,
});

for (const kind of [TOLL_ACCOUNT_KIND, TOLL_TAG_KIND, TOLL_CHARGE_KIND]) {
  registerEventVisibility(kind, readsAll);
}
// Shown whole to whoever is shown the event at all.

registerChangeView<AccountRecord>(TOLL_ACCOUNT_KIND, {
  view: accountFields,
  mask: () => new Set(["name", "accountNumber", "timezone", "archived"]),
});
registerChangeView<TagRecord>(TOLL_TAG_KIND, {
  view: tagFields,
  mask: () => new Set(["number", "note", "vehicles"]),
});
registerChangeView<ChargeRecord>(TOLL_CHARGE_KIND, {
  view: (r) => ({ ...chargeFields(r), ...officeFields(r) }),
  mask: () =>
    new Set(["truckId", "trailerId", "driverId", "tripId", "matchedBy", "review", "reviewNote", "flags"]),
});
