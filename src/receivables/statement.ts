import { and, desc, eq, inArray } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { customer, customerStatement, factor, invoice } from "../db/schema/index.js";
import { getBrand, logoBytes } from "../email/brand.js";
import { renderEmail } from "../email/render.js";
import { queueEmail } from "../email/store.js";
import { writeEvent } from "../events/journal.js";
import { Problem } from "../http/problems.js";
import { money, PdfWriter } from "../pdf/document.js";
import { creditAsOf, openInvoicesAsOf } from "./reports.js";

// A customer statement (RC10): every invoice the customer still owed on a
// day, with its age, and any credit on account. The PDF is kept with who it
// was sent to, so what a customer was told can be shown again. Emailing it
// queues one message per address (purpose statement); the email.send job
// attaches the kept PDF.

export const STATEMENT_KIND = "customer_statement" as const;
export type StatementRow = typeof customerStatement.$inferSelect;

const usDate = (day: string) => {
  const [y, m, d] = day.split("-");
  return `${m}/${d}/${y}`;
};

const BUCKET_LABEL: Record<string, string> = {
  current: "Current",
  days1to30: "1-30",
  days31to60: "31-60",
  days61to90: "61-90",
  over90: "Over 90",
};

export async function createStatement(
  tx: Tx,
  actor: SignedIn,
  customerId: string,
  input: { asOf: string; send: boolean; to?: string[] | undefined },
  ctx: { emailOn: boolean; messageIdDomain: string },
): Promise<StatementRow | undefined> {
  const [c] = await tx.select().from(customer).where(eq(customer.id, customerId));
  if (!c) return undefined;
  const to = input.send ? (input.to?.length ? input.to : c.invoiceEmails) : [];
  if (input.send && !ctx.emailOn) {
    throw new Problem(409, "email-unavailable", "Conflict", "Email is not set up for this fleet");
  }
  if (input.send && !to.length) {
    throw new Problem(
      409,
      "no-recipients",
      "Conflict",
      "The customer has no invoice email address; give to, or download the statement instead",
    );
  }
  const open = await openInvoicesAsOf(tx, input.asOf, "due", customerId);
  const credit = (await creditAsOf(tx, input.asOf, customerId)).get(customerId) ?? 0;
  const brand = await getBrand(tx);
  const logo = await logoBytes(tx);
  const owed = open.reduce((s, o) => s + Math.round(o.balance * 100), 0) / 100;
  const w = await PdfWriter.open(
    `Statement ${input.asOf} - ${c.name}`,
    `${brand.name} statement of account for ${c.name} as of ${input.asOf}`,
    new Date(`${input.asOf}T12:00:00Z`),
  );
  await w.header(
    { name: brand.name, logo: logo ? { bytes: logo.bytes, mediaType: logo.mediaType } : null },
    "STATEMENT",
    [
      ["As of", usDate(input.asOf)],
      ["Amount due", money(Math.max(owed - credit, 0))],
    ],
  );
  const billTo = [c.name];
  if (c.billingLine1) {
    billTo.push(c.billingLine1);
    if (c.billingLine2) billTo.push(c.billingLine2);
    billTo.push(`${c.billingCity ?? ""}, ${c.billingState ?? ""} ${c.billingPostalCode ?? ""}`.trim());
  }
  w.blocks(["Bill to", billTo]);
  w.heading("Open invoices");
  if (open.length) {
    w.table(
      [
        { label: "Invoice", width: 110 },
        { label: "Date", width: 70 },
        { label: "Due", width: 70 },
        { label: "Days past due", width: 80, align: "right" },
        { label: "Total", width: 90, align: "right" },
        { label: "Balance", width: 96, align: "right" },
      ],
      open.map((o) => [
        o.invoiceNumber,
        usDate(o.invoicedOn),
        usDate(o.dueOn),
        o.daysPast > 0 ? String(o.daysPast) : "",
        money(o.total),
        money(o.balance),
      ]),
    );
  } else {
    w.paragraph("Nothing is owed. Thank you.");
  }
  const buckets: Record<string, number> = {
    current: 0,
    days1to30: 0,
    days31to60: 0,
    days61to90: 0,
    over90: 0,
  };
  for (const o of open) buckets[o.bucket] = (buckets[o.bucket] ?? 0) + Math.round(o.balance * 100);
  w.heading("Aging");
  w.table(
    Object.keys(BUCKET_LABEL).map((k) => ({
      label: BUCKET_LABEL[k] ?? k,
      width: 103,
      align: "right" as const,
    })),
    [Object.keys(BUCKET_LABEL).map((k) => money((buckets[k] ?? 0) / 100))],
  );
  w.totals([
    ["Open invoices", money(owed)],
    ...(credit > 0 ? ([["Credit on account", money(-credit)]] as Array<[string, string]>) : []),
    ["Amount due", money(Math.max(owed - credit, 0))],
  ]);
  // Invoices assigned to a factor are paid to it, not to the fleet (FC3).
  if (open.length) {
    const assigned = await tx
      .select({ number: invoice.invoiceNumber, factor: factor.name, remit: factor.remitName })
      .from(invoice)
      .innerJoin(factor, eq(factor.id, invoice.factorId))
      .where(
        inArray(
          invoice.id,
          open.map((o) => o.id),
        ),
      );
    const byFactor = new Map<string, string[]>();
    for (const a of assigned) {
      const key = a.remit ?? a.factor;
      byFactor.set(key, [...(byFactor.get(key) ?? []), a.number]);
    }
    for (const [payee, numbers] of byFactor) {
      w.paragraph(
        `Invoice${numbers.length === 1 ? "" : "s"} ${numbers.join(", ")} ${numbers.length === 1 ? "has" : "have"} been assigned to ${payee}: pay ${numbers.length === 1 ? "it" : "them"} only to ${payee} at the remit-to address on the invoice.`,
      );
    }
  }
  const pdf = Buffer.from(await w.bytes());
  const [row] = await tx
    .insert(customerStatement)
    .values({ customerId, asOf: input.asOf, pdf, recipients: to, createdBy: actor.principalId })
    .returning();
  if (!row) throw new Error("statement insert returned nothing");
  if (to.length) {
    const r = renderEmail(brand, {
      preheader: `Statement as of ${usDate(input.asOf)}: ${money(Math.max(owed - credit, 0))} due`,
      heading: `Statement of account`,
      paragraphs: [
        `Please find attached your statement as of ${usDate(input.asOf)}: ${open.length} open invoice${open.length === 1 ? "" : "s"}, ${money(Math.max(owed - credit, 0))} due.`,
      ],
      footer: [
        `Sent by ${brand.name} to the invoice address on file. Reply to this message with any question.`,
      ],
    });
    for (const address of to) {
      await queueEmail(
        tx,
        {
          to: address,
          purpose: "statement",
          subject: `Statement as of ${usDate(input.asOf)} - ${brand.name}`,
          text: r.text,
          html: r.html,
          attachments: [
            ...(r.usesLogo ? [{ kind: "brand-logo" as const, cid: "logo" }] : []),
            { kind: "customer-statement" as const, statementId: row.id },
          ],
          related: { kind: STATEMENT_KIND, id: row.id },
          createdBy: actor.principalId,
        },
        ctx.messageIdDomain,
      );
    }
  }
  writeEvent(tx, {
    type: `${STATEMENT_KIND}.created`,
    entityKind: STATEMENT_KIND,
    entityId: row.id,
    actor,
    payload: { customerId, asOf: input.asOf, recipients: to, amountDue: Math.max(owed - credit, 0) },
  });
  return row;
}

export async function listStatements(db: Pick<Tx, "select">, customerId: string) {
  return db
    .select({
      id: customerStatement.id,
      customerId: customerStatement.customerId,
      asOf: customerStatement.asOf,
      recipients: customerStatement.recipients,
      createdBy: customerStatement.createdBy,
      createdAt: customerStatement.createdAt,
    })
    .from(customerStatement)
    .where(eq(customerStatement.customerId, customerId))
    .orderBy(desc(customerStatement.createdAt), desc(customerStatement.id))
    .limit(200);
}

export async function findStatement(db: Pick<Tx, "select">, customerId: string, id: string) {
  const [row] = await db
    .select()
    .from(customerStatement)
    .where(and(eq(customerStatement.id, id), eq(customerStatement.customerId, customerId)));
  return row;
}
