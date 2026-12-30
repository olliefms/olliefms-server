import { asc, eq } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  blob,
  complianceRecord,
  customer,
  document,
  documentLink,
  documentPage,
} from "../db/schema/index.js";
import { getBrand } from "../email/brand.js";
import { renderEmail } from "../email/render.js";
import { queueEmail } from "../email/store.js";
import { writeEvent } from "../events/journal.js";
import { complianceState, Problem } from "../http/problems.js";
import { DELIVERY_MAX_BYTES } from "../invoices/delivery.js";
import { coverageLabel, requirementsOf } from "./insurance.js";
import { unavailable } from "./links.js";
import { COMPLIANCE_KIND, labelOf } from "./store.js";

// Certificates of insurance (decision PI19): send the one on file to a
// customer or broker, or ask the policy's agent for a new one naming a
// certificate holder. Both queue email (src/email); the job sends it.

export const CERTIFICATE_TYPES = ["certificate_of_insurance", "insurance"] as const;

export type EmailContext = { emailOn: boolean; messageIdDomain: string };

const emailOff = () =>
  new Problem(409, "email-unavailable", "Conflict", "Email is not set up for this fleet");

const usd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

async function livePolicy(tx: Tx, id: string) {
  const [row] = await tx.select().from(complianceRecord).where(eq(complianceRecord.id, id)).for("share");
  if (!row) return undefined;
  if (row.kind !== "insurance") throw complianceState("Only an insurance policy has a certificate");
  if (row.archivedAt) throw complianceState("The policy is archived; restore it first");
  // The emails speak in the company's name.
  if (row.carrierId) {
    throw complianceState("The policy is the carrier's you are leased to; its certificates come from them");
  }
  return row;
}

async function customerOf(tx: Tx, id: string) {
  const [c] = await tx.select().from(customer).where(eq(customer.id, id));
  if (!c) throw unavailable("customerId", `No customer ${id}`);
  if (c.archivedAt) throw unavailable("customerId", "The customer is archived");
  return c;
}

export type SendCertificateInput = {
  to: string[];
  documentId?: string | undefined;
  customerId?: string | undefined;
  message?: string | null | undefined;
};

// Emails the certificate linked to the policy (the one named, else the
// newest certificate_of_insurance) to each address, its pages as they are
// now merged into one PDF; customerId records who it was for.
export async function sendCertificate(
  tx: Tx,
  actor: SignedIn,
  recordId: string,
  input: SendCertificateInput,
  ctx: EmailContext & { today: string; mayRead: (tx: Tx, documentId: string) => Promise<boolean> },
) {
  const policy = await livePolicy(tx, recordId);
  if (!policy) return undefined;
  // A certificate goes out only while the policy is in force (PI19).
  if (policy.expiresOn && policy.expiresOn < ctx.today) {
    throw complianceState(`The policy ran out on ${policy.expiresOn}; send the renewal's certificate`);
  }
  if (policy.validFrom && policy.validFrom > ctx.today) {
    throw complianceState(`The policy starts on ${policy.validFrom}; send it from then`);
  }
  if (!ctx.emailOn) throw emailOff();
  const linked = await tx
    .select({ id: document.id, type: document.type, title: document.title, archivedAt: document.archivedAt })
    .from(documentLink)
    .innerJoin(document, eq(document.id, documentLink.documentId))
    .where(eq(documentLink.complianceRecordId, recordId))
    .orderBy(asc(document.id));
  const usable = linked.filter(
    (d) => d.archivedAt === null && (CERTIFICATE_TYPES as readonly string[]).includes(d.type),
  );
  const doc = input.documentId
    ? usable.find((d) => d.id === input.documentId)
    : [...usable].reverse().find((d) => d.type === "certificate_of_insurance");
  if (!doc || !(await ctx.mayRead(tx, doc.id))) {
    throw unavailable(
      "documentId",
      input.documentId || doc
        ? "That document is not a certificate or policy linked to this policy"
        : "No certificate_of_insurance document is linked to this policy; upload one and add it to documentIds",
    );
  }
  const pages = await tx
    .select({ sha256: documentPage.sha256, mediaType: blob.mediaType, size: blob.size })
    .from(documentPage)
    .innerJoin(blob, eq(blob.sha256, documentPage.sha256))
    .where(eq(documentPage.documentId, doc.id))
    .orderBy(asc(documentPage.position));
  if (!pages.length) throw unavailable("documentId", "The certificate has no pages");
  if (pages.reduce((n, p) => n + p.size, 0) > DELIVERY_MAX_BYTES) {
    throw unavailable("documentId", "The certificate is too large to email (over 20 MB)");
  }
  const c = input.customerId ? await customerOf(tx, input.customerId) : null;
  const brand = await getBrand(tx);
  const what = `${labelOf(policy)}${policy.number ? ` ${policy.number}` : ""}`;
  const r = renderEmail(brand, {
    preheader: `Certificate of insurance from ${brand.name}`,
    heading: "Certificate of insurance",
    paragraphs: [
      `Please find attached ${brand.name}'s certificate of insurance (${what}${policy.expiresOn ? `, policy term through ${policy.expiresOn}` : ""}).`,
      ...(input.message ? [input.message] : []),
    ],
    footer: [`Sent by ${brand.name}. Reply to this message with any question.`],
  });
  const filename = `Certificate-of-insurance${policy.number ? `-${policy.number.replace(/[^A-Za-z0-9-]/g, "")}` : ""}.pdf`;
  const to = [...new Set(input.to.map((a) => a.trim().toLowerCase()))];
  for (const address of to) {
    await queueEmail(
      tx,
      {
        to: address,
        purpose: "certificate",
        subject: `Certificate of insurance - ${brand.name}`,
        text: r.text,
        html: r.html,
        attachments: [
          ...(r.usesLogo ? [{ kind: "brand-logo" as const, cid: "logo" }] : []),
          {
            kind: "document" as const,
            filename,
            pages: pages.map((p) => ({ sha256: p.sha256, mediaType: p.mediaType })),
          },
        ],
        related: { kind: COMPLIANCE_KIND, id: recordId },
        createdBy: actor.principalId,
      },
      ctx.messageIdDomain,
    );
  }
  writeEvent(tx, {
    type: `${COMPLIANCE_KIND}.certificate_sent`,
    entityKind: COMPLIANCE_KIND,
    entityId: recordId,
    actor,
    // Outside addresses stay in the email log, not the journal.
    payload: { documentId: doc.id, recipients: to.length, customerId: c?.id ?? null },
  });
  return { documentId: doc.id, to, customerId: c?.id ?? null };
}

export type RequestCertificateInput = {
  customerId?: string | undefined;
  // Who the certificate names, when no customer is given (or in its place).
  holderName?: string | null | undefined;
  holderAddress?: string | null | undefined;
  additionalInsured?: boolean | undefined;
  message?: string | null | undefined;
};

// Asks the policy's agent (agentEmail) for a certificate naming a holder:
// the customer named (its billing name and address, and its insurance
// requirements), or the holder given. The agent's reply comes to the
// fleet's reply-to address.
export async function requestCertificate(
  tx: Tx,
  actor: SignedIn,
  recordId: string,
  input: RequestCertificateInput,
  ctx: EmailContext,
) {
  const policy = await livePolicy(tx, recordId);
  if (!policy) return undefined;
  if (!ctx.emailOn) throw emailOff();
  if (!policy.agentEmail) {
    throw new Problem(409, "no-recipients", "Conflict", "The policy has no agentEmail; set it first");
  }
  const c = input.customerId ? await customerOf(tx, input.customerId) : null;
  const holderName = input.holderName ?? c?.name;
  if (!holderName) throw unavailable("holderName", "Name the certificate holder, or give customerId");
  const address =
    input.holderAddress ??
    (c?.billingLine1
      ? [
          c.billingLine1,
          c.billingLine2,
          `${c.billingCity}, ${c.billingState}${c.billingPostalCode ? ` ${c.billingPostalCode}` : ""}`,
        ]
          .filter(Boolean)
          .join(", ")
      : null);
  const wants = c ? await requirementsOf(tx, c.id) : [];
  const additional = input.additionalInsured ?? wants.some((w) => w.additionalInsured);
  const brand = await getBrand(tx);
  const what = `${labelOf(policy)}${policy.number ? ` ${policy.number}` : ""}`;
  const r = renderEmail(brand, {
    preheader: `Certificate request from ${brand.name}`,
    heading: "Certificate of insurance request",
    paragraphs: [
      `${brand.name}${policy.namedInsured ? ` (named insured: ${policy.namedInsured})` : ""} asks for a certificate of insurance for policy ${what}, naming as certificate holder:`,
      address ? `${holderName}, ${address}` : holderName,
      ...(additional ? ["Please name the certificate holder as additional insured."] : []),
      ...(wants.length
        ? [
            `The holder asks for: ${wants
              .map(
                (w) =>
                  `${coverageLabel(w.type)}${w.minLimit === null ? "" : ` of at least ${usd(w.minLimit)}`}`,
              )
              .join("; ")}.`,
          ]
        : []),
      ...(input.message ? [input.message] : []),
      "Please reply to this message with the certificate attached.",
    ],
    footer: [`Sent by ${brand.name}.`],
  });
  await queueEmail(
    tx,
    {
      to: policy.agentEmail,
      purpose: "certificate",
      subject: `Certificate request: ${holderName} - ${brand.name}`,
      text: r.text,
      html: r.html,
      attachments: r.usesLogo ? [{ kind: "brand-logo", cid: "logo" }] : [],
      related: { kind: COMPLIANCE_KIND, id: recordId },
      createdBy: actor.principalId,
    },
    ctx.messageIdDomain,
  );
  writeEvent(tx, {
    type: `${COMPLIANCE_KIND}.certificate_requested`,
    entityKind: COMPLIANCE_KIND,
    entityId: recordId,
    actor,
    payload: { to: policy.agentEmail, customerId: c?.id ?? null, holderName, additionalInsured: additional },
  });
  return { to: policy.agentEmail, holderName, additionalInsured: additional };
}
