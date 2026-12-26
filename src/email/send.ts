import { and, eq, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { customerStatement, emailMessage, factoringSchedule } from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { AttachmentsUnbuildable, deliveryAttachments, noteEmailOutcome } from "../invoices/delivery.js";
import { enqueue } from "../jobs/queue.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { asSystem } from "../tenancy/context.js";
import { noteWarned, warningStands } from "../tenancy/deletion.js";
import { noteUsage } from "../usage/meter.js";
import { getBrand, logoBytes } from "./brand.js";
import { documentAttachments } from "./documentPdf.js";
import { getTenantSmtp, openTenantPassword } from "./settings.js";
import { addSuppression, EMAIL_JOB, EMAIL_MAX_ATTEMPTS, findMessage, pruneMessages } from "./store.js";
import {
  EmailSendError,
  type EmailTransport,
  type OutboundMessage,
  resolveTenantSmtpHost,
  SmtpTargetError,
  serverTransport,
  smtpTransport,
} from "./transport.js";

// The email.send job (decision B3): one queued message to its address, through
// the tenant's own SMTP server when it has one (and EMAIL_TENANT_SMTP is on),
// else the server's default. Runs in the delivery lane, never in a request.

// The wait after each failed try: about 1 min, 5 min, 30 min, 2 h, 4 h, 8 h
// and 8 h: eight tries over about a day.
export const RETRY_SCHEDULE_MS = [60_000, 300_000, 1_800_000, 7_200_000, 14_400_000, 28_800_000, 28_800_000];

export type EmailDeps = {
  // Where document pages live, for an invoice's attachments.
  blobs?: BlobStore;
  config: Pick<Config, "email" | "publicBaseUrl"> & { modules: { secretKey: Buffer | null } };
  // Tests pass their own; by default the server's transport and nodemailer.
  serverTransport?: () => Promise<EmailTransport | null>;
  tenantTransport?: (s: Parameters<typeof smtpTransport>[0], pinned: string) => EmailTransport;
  resolveHost?: (host: string) => Promise<string>;
  now?: () => Date;
};

// The domain in each Message-ID: the server's From address's, else its host.
export function emailDomain(config: Pick<Config, "email" | "publicBaseUrl">): string {
  const from = config.email.from;
  if (from) return from.slice(from.lastIndexOf("@") + 1).toLowerCase();
  return new URL(config.publicBaseUrl).hostname;
}

// Whether this tenant can send at all: its own SMTP server, or the server's.
export async function emailAvailable(db: Pick<Db, "select">, config: EmailDeps["config"]) {
  if (config.email.provider !== "off") return true;
  return config.email.tenantSmtp && (await getTenantSmtp(db)) !== null;
}

let cachedServer: Promise<EmailTransport | null> | null = null;
let cachedFor: EmailDeps["config"]["email"] | null = null;
function defaultServerTransport(config: EmailDeps["config"]) {
  const cfg = config.email;
  if (!cachedServer || cachedFor !== cfg) {
    cachedFor = cfg;
    cachedServer = serverTransport(cfg, emailDomain(config));
  }
  return cachedServer;
}

// biome-ignore lint/suspicious/noExplicitAny: SQL increments as well as values
const finish = (db: Db, id: string, set: Record<string, any>) =>
  db.update(emailMessage).set(set).where(eq(emailMessage.id, id));

// The body is kept only until the message is finished with: it can hold a
// secret link (decision B3).
const DROP_BODY = { bodyText: null, bodyHtml: null } as const;

// In a demo company nothing is sent, and its email list shows the message as if
// it had been, so that whoever tries it out sees what they would.
async function pretendSent(db: Db, id: string): Promise<void> {
  const m = await findMessage(db, id);
  if (m?.status !== "queued") return;
  await finish(db, m.id, { ...DROP_BODY, status: "sent", sentAt: new Date(), lastError: null });
  await noteEmailOutcome(db, m, "sent");
}

export async function sendQueuedEmail(db: Db, deps: EmailDeps, id: string, attempt: number): Promise<string> {
  const now = deps.now?.() ?? new Date();
  const m = await findMessage(db, id);
  if (m?.status !== "queued") return "done";
  const cfg = deps.config.email;
  const fail = async (why: string) => {
    await finish(db, m.id, { ...DROP_BODY, status: "failed", lastError: why });
    await noteEmailOutcome(db, m, "failed", why);
    return "failed";
  };
  if (m.bodyText === null) return fail("the message has no body");
  // The company was opened again, or the deletion called off, since it was queued.
  if (m.purpose === "company.deletion" && !(await warningStands(db, m.createdAt))) {
    await finish(db, m.id, { ...DROP_BODY, status: "cancelled", lastError: "the deletion was called off" });
    return "cancelled";
  }

  // Which transport: the tenant's own, else the server's.
  const own = cfg.tenantSmtp ? await getTenantSmtp(db) : null;
  let transport: EmailTransport | null;
  let fromAddress: string;
  let which: "server" | "tenant";
  try {
    if (own) {
      const pinned = await (deps.resolveHost ?? resolveTenantSmtpHost)(own.host);
      const settings = {
        host: own.host,
        port: own.port,
        tls: own.tls,
        user: own.user,
        password: openTenantPassword(deps.config.modules.secretKey, own),
      };
      transport = (deps.tenantTransport ?? ((s, p) => smtpTransport(s, { pinnedAddress: p })))(
        settings,
        pinned,
      );
      fromAddress = own.fromAddress;
      which = "tenant";
    } else {
      transport = await (deps.serverTransport ?? (() => defaultServerTransport(deps.config)))();
      fromAddress = cfg.from ?? "";
      which = "server";
    }
  } catch (err) {
    // A tenant host that does not resolve, or resolves inside the network, or a
    // password that does not open: the office can fix it, so try again later.
    const why = err instanceof SmtpTargetError ? `refused SMTP host: ${err.message}` : (err as Error).message;
    await finish(db, m.id, { attempts: sql`${emailMessage.attempts} + 1`, lastError: why });
    throw new RetryableJobError(why, RETRY_SCHEDULE_MS[Math.min(attempt, RETRY_SCHEDULE_MS.length) - 1]);
  }
  if (!transport || !fromAddress) return fail("email is turned off on this server (EMAIL_PROVIDER)");

  const brand = await getBrand(db);
  const attachments: OutboundMessage["attachments"] = [];
  for (const a of m.attachments) {
    if (a.kind === "invoice-delivery") {
      if (!deps.blobs) return fail("this server cannot read documents to attach");
      try {
        attachments.push(...(await deliveryAttachments(db, deps.blobs, a.deliveryId)));
      } catch (err) {
        if (err instanceof AttachmentsUnbuildable)
          return fail(`the attachments could not be built: ${err.message}`);
        // The blob store not answering: try again later.
        const why = `the attachments could not be read: ${(err as Error).message}`;
        await finish(db, m.id, { attempts: sql`${emailMessage.attempts} + 1`, lastError: why });
        throw new RetryableJobError(why, RETRY_SCHEDULE_MS[Math.min(attempt, RETRY_SCHEDULE_MS.length) - 1]);
      }
      continue;
    }
    if (a.kind === "document") {
      if (!deps.blobs) return fail("this server cannot read documents to attach");
      try {
        attachments.push(...(await documentAttachments(deps.blobs, a.filename, a.pages)));
      } catch (err) {
        if (err instanceof AttachmentsUnbuildable)
          return fail(`the attachments could not be built: ${err.message}`);
        const why = `the attachments could not be read: ${(err as Error).message}`;
        await finish(db, m.id, { attempts: sql`${emailMessage.attempts} + 1`, lastError: why });
        throw new RetryableJobError(why, RETRY_SCHEDULE_MS[Math.min(attempt, RETRY_SCHEDULE_MS.length) - 1]);
      }
      continue;
    }
    if (a.kind === "customer-statement") {
      const [st] = await db
        .select({ pdf: customerStatement.pdf, asOf: customerStatement.asOf })
        .from(customerStatement)
        .where(eq(customerStatement.id, a.statementId));
      if (!st) return fail("the statement to attach is gone");
      attachments.push({
        filename: `Statement-${st.asOf}.pdf`,
        contentType: "application/pdf",
        content: Buffer.from(st.pdf),
      });
      continue;
    }
    if (a.kind === "factoring-schedule") {
      const [sch] = await db
        .select({ pdf: factoringSchedule.pdf, number: factoringSchedule.scheduleNumber })
        .from(factoringSchedule)
        .where(eq(factoringSchedule.id, a.scheduleId));
      if (!sch?.pdf) return fail("the schedule to attach is gone");
      attachments.push({
        filename: `Schedule-${sch.number}.pdf`,
        contentType: "application/pdf",
        content: Buffer.from(sch.pdf),
      });
      continue;
    }
    const logo = await logoBytes(db);
    if (logo)
      attachments.push({
        cid: a.cid,
        filename: `logo.${logo.mediaType.slice(6)}`,
        contentType: logo.mediaType,
        content: logo.bytes,
      });
  }
  // A message that names cid:logo when the logo has since been removed falls
  // back to its text part only.
  const html = m.bodyHtml && (attachments.length || !m.bodyHtml.includes("cid:logo")) ? m.bodyHtml : null;
  await finish(db, m.id, { attempts: sql`${emailMessage.attempts} + 1` });
  try {
    await transport.send({
      from: { name: brand.name, address: fromAddress },
      replyTo: brand.replyTo,
      to: m.toAddress,
      subject: m.subject,
      text: m.bodyText,
      html,
      messageId: m.messageIdHeader,
      headers: { ...m.headers, "X-OllieFMS-Purpose": m.purpose },
      attachments,
    });
  } catch (err) {
    const e = err instanceof EmailSendError ? err : new EmailSendError((err as Error).message, false);
    if (e.permanent) {
      await finish(db, m.id, { ...DROP_BODY, status: "failed", lastError: e.message, transport: which });
      if (e.aboutAddress) await addSuppression(db, m.toAddress, "rejected", e.message);
      await noteEmailOutcome(db, m, "failed", e.message);
      return "rejected";
    }
    await finish(db, m.id, { lastError: e.message, transport: which });
    throw new RetryableJobError(
      e.message,
      RETRY_SCHEDULE_MS[Math.min(attempt, RETRY_SCHEDULE_MS.length) - 1],
    );
  } finally {
    if (which === "tenant") transport.close?.();
  }
  if (which === "server") noteUsage("emails");
  await finish(db, m.id, { ...DROP_BODY, status: "sent", sentAt: now, lastError: null, transport: which });
  if (m.purpose === "company.deletion") await noteWarned(db, m.createdAt);
  await noteEmailOutcome(db, m, "sent");
  return "sent";
}

export function emailHandler(db: Db, deps: EmailDeps): JobHandler {
  return {
    kind: EMAIL_JOB,
    lane: "delivery",
    outside: { inDemo: (payload) => pretendSent(db, String(payload.messageId)) },
    maxAttempts: EMAIL_MAX_ATTEMPTS,
    // The schedule comes from each retry's wait (RETRY_SCHEDULE_MS).
    backoff: { baseMs: 1_000, capMs: 1_000 },
    async run(payload, job) {
      await sendQueuedEmail(db, deps, String(payload.messageId), job.attempts);
    },
    async giveUp(payload, error) {
      // Only a message still queued: one already sent stays sent.
      const [m] = await db
        .update(emailMessage)
        .set({ ...DROP_BODY, status: "failed", lastError: error.slice(0, 300) })
        .where(and(eq(emailMessage.id, String(payload.messageId)), eq(emailMessage.status, "queued")))
        .returning();
      if (m) await noteEmailOutcome(db, m, "failed", error.slice(0, 300));
    },
  };
}

export const EMAIL_PRUNE_JOB = "email.prune";
const DAY_MS = 86_400_000;

// Instance work: every tenant's old messages.
export const queueEmailPrune = (db: Db, runAfter = new Date()) =>
  asSystem(() =>
    enqueue(db, { kind: EMAIL_PRUNE_JOB, dedupeKey: EMAIL_PRUNE_JOB, maxAttempts: 5, runAfter }),
  );

export function emailPruneHandler(db: Db, config: Pick<Config, "email">): JobHandler {
  return {
    kind: EMAIL_PRUNE_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: 3_600_000 },
    async run() {
      await asSystem(() => pruneMessages(db, new Date(Date.now() - config.email.logRetentionDays * DAY_MS)));
      await queueEmailPrune(db, new Date(Date.now() + DAY_MS));
    },
  };
}
