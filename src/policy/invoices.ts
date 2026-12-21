import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import type { Address } from "../http/address.js";
import { INVOICE_KIND, type InvoiceRecord } from "../invoices/store.js";
import { fields, internal, present } from "./present.js";
import { scopeMask } from "./scopeMask.js";

// Who may see invoices, and what of one is shown. An invoice is part of the
// load it bills: loads:read (every load, not :self) sees it, its number,
// dates, bill-to and payment; its lines, total and balance need rates:read as well,
// as a load's revenue lines do. Writes need loads:invoice (the routes).

export type InvoiceLineView = {
  id: string;
  loadId: string;
  rateItemId: string | null;
  type: string;
  description: string | null;
  amount: number;
};

export type InvoiceView = {
  id: string;
  invoiceNumber: string;
  status: string;
  kind: string;
  overdue: boolean;
  load: { id: string; loadNumber: string };
  loads: Array<{ id: string; loadNumber: string }>;
  supplements: { id: string; invoiceNumber: string } | null;
  customerId: string;
  factorId: string | null;
  invoicedOn: string;
  dueOn: string;
  paymentTermsDays: number | null;
  billTo: {
    name: string;
    address: Address | null;
    emails: string[];
    mcNumber: string | null;
  };
  lines: InvoiceLineView[];
  total: number;
  balance: number;
  amountPaid: number;
  amountAdjusted: number;
  notes: string | null;
  payment: { paidOn: string; recordedAt: string; recordedBy: string } | null;
  voided: { reason: string; voidedAt: string; voidedBy: string } | null;
  documentsWaived: { reason: string } | null;
  pdf: { version: number; url: string } | null;
  lastSentAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const BASE = fields<InvoiceView>()(
  "id",
  "invoiceNumber",
  "status",
  "kind",
  "overdue",
  "load",
  "loads",
  "supplements",
  "customerId",
  "factorId",
  "invoicedOn",
  "dueOn",
  "paymentTermsDays",
  "billTo",
  "notes",
  "payment",
  "voided",
  "documentsWaived",
  "lastSentAt",
  "createdBy",
  "createdAt",
  "updatedAt",
);
// The PDF prints the lines and total, so it is shown with them.
const RATES = fields<InvoiceView>()("lines", "total", "balance", "amountPaid", "amountAdjusted", "pdf");
const NOTHING = fields<InvoiceView>()();

export const invoiceFieldMask = (p: SignedIn) =>
  covers(p.scopes, SCOPE.loadsRead) || covers(p.scopes, SCOPE.loadsInvoice)
    ? scopeMask(p.scopes, BASE, [{ scope: SCOPE.ratesRead, fields: RATES }])
    : NOTHING;

// Only a caller who reaches every load reaches invoices.
export const canReadInvoices = (p: SignedIn) => reachOf(p, SCOPE.loadsRead).kind === "all";
export const canReadInvoice = (p: SignedIn) =>
  canReadInvoices(p) && inReach(reachOf(p, SCOPE.loadsRead), { driverProfileIds: [], truckId: null });
// The PDF prints what the invoice bills: rates:read as well.
export const canReadInvoicePdf = (p: SignedIn) => canReadInvoice(p) && hasScope(p.scopes, SCOPE.ratesRead);

function viewOf(row: InvoiceRecord, today: string): InvoiceView {
  return {
    id: row.id,
    invoiceNumber: row.invoiceNumber,
    status: row.status,
    overdue: (row.status === "issued" || row.status === "partial") && row.dueOn < today,
    kind: row.kind,
    load: { id: row.loads[0]?.id ?? "", loadNumber: row.loads[0]?.loadNumber ?? "" },
    loads: row.loads.map((l) => ({ id: l.id, loadNumber: l.loadNumber })),
    supplements: row.supplements,
    customerId: row.customerId,
    factorId: row.factorId,
    invoicedOn: row.invoicedOn,
    dueOn: row.dueOn,
    paymentTermsDays: row.paymentTermsDays,
    billTo: {
      name: row.billToName,
      address:
        row.billToLine1 === null
          ? null
          : {
              line1: row.billToLine1,
              line2: row.billToLine2,
              city: row.billToCity ?? "",
              state: row.billToState ?? "",
              postalCode: row.billToPostalCode,
              country: row.billToCountry ?? "",
            },
      emails: row.billToEmails,
      mcNumber: row.billToMcNumber,
    },
    lines: row.lines.map((l) => ({
      id: l.id,
      loadId: l.loadId,
      rateItemId: l.rateItemId,
      type: l.type,
      description: l.description,
      amount: Number(l.amount),
    })),
    total: Number(row.total),
    balance: Number(row.balance),
    amountPaid: row.amountPaid,
    amountAdjusted: row.amountAdjusted,
    notes: row.notes,
    payment:
      row.paidOn && row.paidAt && row.paidBy
        ? { paidOn: row.paidOn, recordedAt: row.paidAt.toISOString(), recordedBy: row.paidBy }
        : null,
    voided:
      row.voidedAt && row.voidedBy && row.voidReason
        ? { reason: row.voidReason, voidedAt: row.voidedAt.toISOString(), voidedBy: row.voidedBy }
        : null,
    documentsWaived: row.documentsWaivedReason ? { reason: row.documentsWaivedReason } : null,
    pdf: row.pdfVersion ? { version: row.pdfVersion, url: `/v1/invoices/${row.id}/pdf` } : null,
    lastSentAt: row.lastSentAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// today is the fleet's date (YYYY-MM-DD), which decides overdue.
export const presentInvoice = (p: SignedIn, row: InvoiceRecord, today: string) =>
  present(internal(viewOf(row, today)), invoiceFieldMask(p));

// An invoice's events go to whoever may read loads, with old and new values
// masked like the invoice (lines and total need rates:read). overdue is never
// a changed name, so the view's date does not matter here.
registerEventVisibility(INVOICE_KIND, (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.loadsRead));
registerChangeView<InvoiceRecord>(INVOICE_KIND, {
  view: (row) => viewOf(row, ""),
  mask: (p) => invoiceFieldMask(p as SignedIn),
});
