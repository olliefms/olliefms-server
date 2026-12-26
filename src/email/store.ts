import { and, desc, eq, lt, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import {
  type EmailAttachment,
  type EmailPurpose,
  type EmailStatus,
  emailMessage,
  emailSuppression,
} from "../db/schema/index.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { uuidv7 } from "../ids.js";
import { enqueue } from "../jobs/queue.js";

// Every write to email_message and email_suppression outside the send job
// (send.ts). Email is a core service (decision B1): any feature queues a
// message here, in its own transaction, and the email.send job sends it after
// commit, never in a request.

export const EMAIL_JOB = "email.send";
// About a day of tries (send.ts RETRY_SCHEDULE_MS).
export const EMAIL_MAX_ATTEMPTS = 8;

export type MessageRow = typeof emailMessage.$inferSelect;
export type SuppressionRow = typeof emailSuppression.$inferSelect;

export type NewEmail = {
  to: string;
  purpose: EmailPurpose;
  subject: string;
  text: string;
  html?: string | null;
  attachments?: EmailAttachment[];
  headers?: Record<string, string>;
  related?: { kind: string; id: string };
  createdBy?: string | null;
};

export const normalizeAddress = (address: string) => address.trim().toLowerCase();

export async function isSuppressed(db: Pick<Db, "select">, address: string): Promise<SuppressionRow | null> {
  const [row] = await db
    .select()
    .from(emailSuppression)
    .where(eq(emailSuppression.address, normalizeAddress(address)));
  return row ?? null;
}

// Queues one message, or records it as suppressed when the address is on the
// tenant's suppression list. messageIdDomain names the domain in its
// Message-ID (emailDomain in send.ts).
export async function queueEmail(tx: Tx, m: NewEmail, messageIdDomain: string): Promise<MessageRow> {
  const to = normalizeAddress(m.to);
  const suppressed = await isSuppressed(tx, to);
  const id = uuidv7();
  const [row] = await tx
    .insert(emailMessage)
    .values({
      id,
      purpose: m.purpose,
      toAddress: to,
      subject: m.subject.replace(/\p{Cc}/gu, " ").slice(0, 300),
      bodyText: suppressed ? null : m.text,
      bodyHtml: suppressed ? null : (m.html ?? null),
      attachments: m.attachments ?? [],
      headers: m.headers ?? {},
      status: suppressed ? "suppressed" : "queued",
      lastError: suppressed ? `the address is suppressed (${suppressed.reason})` : null,
      messageIdHeader: `<${id}@${messageIdDomain}>`,
      relatedKind: m.related?.kind ?? null,
      relatedId: m.related?.id ?? null,
      createdBy: m.createdBy ?? null,
    })
    .returning();
  if (!row) throw new Error("queueEmail: insert returned no row");
  if (!suppressed)
    await enqueue(tx, {
      kind: EMAIL_JOB,
      payload: { messageId: id },
      dedupeKey: `email:${id}`,
      maxAttempts: EMAIL_MAX_ATTEMPTS,
    });
  return row;
}

export async function findMessage(db: Pick<Db, "select">, id: string): Promise<MessageRow | undefined> {
  const [row] = await db.select().from(emailMessage).where(eq(emailMessage.id, id));
  return row;
}

export async function listMessages(
  db: Pick<Db, "select">,
  q: Paging & {
    before?: string;
    status?: EmailStatus;
    related?: { kind: string; id: string };
  },
): Promise<Listed<MessageRow>> {
  const filters = and(
    q.status ? eq(emailMessage.status, q.status) : undefined,
    q.related ? eq(emailMessage.relatedKind, q.related.kind) : undefined,
    q.related ? eq(emailMessage.relatedId, q.related.id) : undefined,
  );
  const rows = await db
    .select()
    .from(emailMessage)
    .where(and(filters, q.before ? lt(emailMessage.id, q.before) : undefined))
    .orderBy(desc(emailMessage.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, emailMessage, filters) };
}

export async function addSuppression(
  db: Pick<Db, "insert">,
  address: string,
  reason: SuppressionRow["reason"],
  detail: string | null,
): Promise<void> {
  await db
    .insert(emailSuppression)
    .values({ address: normalizeAddress(address), reason, detail: detail?.slice(0, 300) ?? null })
    .onConflictDoNothing({ target: [emailSuppression.tenantId, emailSuppression.address] });
}

export async function removeSuppression(db: Pick<Db, "delete">, address: string): Promise<boolean> {
  const gone = await db
    .delete(emailSuppression)
    .where(eq(emailSuppression.address, normalizeAddress(address)))
    .returning({ id: emailSuppression.id });
  return gone.length > 0;
}

export async function listSuppressions(
  db: Pick<Db, "select">,
  q: Paging & { after?: string },
): Promise<Listed<SuppressionRow>> {
  const rows = await db
    .select()
    .from(emailSuppression)
    .where(q.after ? sql`${emailSuppression.address} > ${q.after}` : undefined)
    .orderBy(emailSuppression.address)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, emailSuppression, undefined) };
}

// Deletes messages older than the retention, finished or not.
export async function pruneMessages(db: Pick<Db, "delete">, before: Date): Promise<number> {
  const gone = await db
    .delete(emailMessage)
    .where(lt(emailMessage.createdAt, before))
    .returning({ id: emailMessage.id });
  return gone.length;
}
