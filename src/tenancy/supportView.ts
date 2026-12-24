import { and, count, desc, eq, gte, isNotNull, isNull, max, ne, or, sql } from "drizzle-orm";
import { pairedTablets } from "../attention/tablets.js";
import type { ConnectedProgram } from "../core/auth/builtin.js";
import type { Tx } from "../db/client.js";
import {
  adminAudit,
  blob,
  driver,
  emailMessage,
  getTenantSetting,
  job,
  moduleState,
  principal,
  tenantBrand,
  trailer,
  trip,
  truck,
  v2ImportRun,
  webhook,
} from "../db/schema/index.js";
import { EMAIL_SMTP_KEY } from "../email/settings.js";
import { FEATURE_NAMES } from "../features/catalog.js";
import { featuresOff } from "../features/store.js";
import { describeTunables } from "./settings.js";

// How a company is set up and whether it works, for the operator's support
// staff (docs/design/support-view.md). Settings, counts and times only, chosen
// field by field: never a load, pay, a document, a customer, or a person's name
// or address. A truck's own number is the one text the company wrote. An error's own words can hold one, so a failure is given as a
// kind. What is added here must keep to that, and to the hosted privacy policy.

const DAY = 86_400_000;
const LISTED = 20;
// A tablet calls every five minutes; a day covers a night switched off.
const QUIET_MS = DAY;

export const EMAIL_PROBLEMS = [
  "sign-in",
  "unreachable",
  "refused",
  "settings",
  "attachment",
  "off",
  "other",
] as const;
export type EmailProblem = (typeof EMAIL_PROBLEMS)[number];

// From what the mailer kept (src/email/send.ts; classifySmtpError in transport.ts).
export function emailProblem(error: string): EmailProblem {
  if (/^(SMTP 53[0458]\b|EAUTH\b)/.test(error)) return "sign-in";
  if (/^SMTP \d/.test(error)) return "refused";
  if (/^(E(CONN\w*|TIMEDOUT|SOCKET|DNS|TLS|HOSTUNREACH|NETUNREACH|AI_AGAIN)|ENOTFOUND)\b/.test(error))
    return "unreachable";
  if (error.startsWith("refused SMTP host:")) return "settings";
  if (/^(the attachments could not be|this server cannot read documents)/.test(error)) return "attachment";
  if (error.startsWith("email is turned off")) return "off";
  return "other";
}

export async function supportView(
  tx: Tx,
  // None with an outside identity provider, which knows its own programs.
  programsOf: ((tx: Tx, limit: number) => Promise<ConnectedProgram[]>) | undefined,
  now = new Date(),
) {
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
  const n = async (q: PromiseLike<Array<{ n: number }>>) => Number((await q)[0]?.n ?? 0);

  // It holds the operator's lock, so a very large company gets an error rather
  // than keep sign-up waiting.
  await tx.execute(sql`set local statement_timeout = '10s'`);
  // One after another: in a transaction they share a connection.
  const [accounts] = await tx
    .select({ n: count(), seen: max(principal.lastSeenAt) })
    .from(principal)
    .where(and(eq(principal.kind, "user"), eq(principal.status, "active")));
  const drivers = await n(tx.select({ n: count() }).from(driver).where(isNull(driver.archivedAt)));
  const trucks = await n(tx.select({ n: count() }).from(truck).where(isNull(truck.archivedAt)));
  const trailers = await n(tx.select({ n: count() }).from(trailer).where(isNull(trailer.archivedAt)));
  const trips = await n(
    tx
      .select({ n: count() })
      .from(trip)
      .where(gte(trip.createdAt, ago(30))),
  );
  const [stored] = await tx.select({ bytes: sql<string>`coalesce(sum(${blob.size}), 0)` }).from(blob);

  const [sent] = await tx
    .select({ at: max(emailMessage.sentAt) })
    .from(emailMessage)
    .where(eq(emailMessage.status, "sent"));
  const failed = and(eq(emailMessage.status, "failed"), gte(emailMessage.createdAt, ago(7)));
  const waiting = and(eq(emailMessage.status, "queued"), isNotNull(emailMessage.lastError));
  const failedCount = await n(tx.select({ n: count() }).from(emailMessage).where(failed));
  const waitingCount = await n(tx.select({ n: count() }).from(emailMessage).where(waiting));
  const [trouble] = await tx
    .select({ error: emailMessage.lastError, at: emailMessage.updatedAt })
    .from(emailMessage)
    .where(and(isNotNull(emailMessage.lastError), or(failed, waiting)))
    .orderBy(desc(emailMessage.updatedAt))
    .limit(1);
  // One address that refused is no trouble once later mail got through.
  const ongoing = trouble?.error && (!sent?.at || trouble.at > sent.at) ? emailProblem(trouble.error) : null;

  const tablets = await pairedTablets(tx);
  const quiet = tablets
    .map((t) => ({ unitNumber: t.unitNumber, lastSeenAt: t.seenAt, word: t.seenAt ?? t.pairedAt }))
    .filter((t) => t.word.getTime() < now.getTime() - QUIET_MS)
    .sort((a, b) => a.word.getTime() - b.word.getTime());

  const jobsFailed = await n(tx.select({ n: count() }).from(job).where(eq(job.status, "failed")));
  const live = and(eq(webhook.status, "active"), isNull(webhook.deletedAt));
  const webhooks = await n(tx.select({ n: count() }).from(webhook).where(live));
  const failing = await n(
    tx
      .select({ n: count() })
      .from(webhook)
      .where(and(live, sql`${webhook.failedInRow} > 0`)),
  );
  // Off by the server, after too many failures, and not by a person. The reason
  // itself is not passed on.
  const givenUp = await n(
    tx
      .select({ n: count() })
      .from(webhook)
      .where(
        and(
          eq(webhook.status, "disabled"),
          isNull(webhook.deletedAt),
          sql`${webhook.disabledReason} not like 'turned off by %'`,
        ),
      ),
  );
  const programs = (await programsOf?.(tx, LISTED)) ?? [];
  const modules = await tx
    .select({ name: moduleState.name, connection: moduleState.connectionStatus })
    .from(moduleState)
    .where(eq(moduleState.enabled, true))
    .orderBy(moduleState.name);

  const off = await featuresOff(tx);
  const own = (await describeTunables(tx)).flatMap((s) =>
    s.value === null ? [] : [{ name: s.name, summary: s.summary, own: s.value, server: s.instance }],
  );
  const [brand] = await tx
    .select({
      colors: sql<boolean>`${tenantBrand.mainColor} is not null or ${tenantBrand.menuColor} is not null`,
      logo: sql<boolean>`${tenantBrand.logo} is not null`,
    })
    .from(tenantBrand);
  const [run] = await tx
    .select({ kind: v2ImportRun.kind, status: v2ImportRun.status, at: v2ImportRun.createdAt })
    .from(v2ImportRun)
    .where(ne(v2ImportRun.kind, "trial"))
    .orderBy(desc(v2ImportRun.id))
    .limit(1);

  return {
    people: { accounts: Number(accounts?.n ?? 0), lastSeenAt: iso(accounts?.seen), drivers },
    equipment: { trucks, trailers },
    use: { tripsLast30Days: trips, documentBytes: Number(stored?.bytes ?? 0) },
    email: {
      sender: (await getTenantSetting(tx, EMAIL_SMTP_KEY)) ? ("company" as const) : ("server" as const),
      lastSentAt: iso(sent?.at),
      waiting: waitingCount,
      failedLast7Days: failedCount,
      problem: ongoing,
    },
    tablets: {
      paired: tablets.length,
      quiet: quiet.length,
      quietest: quiet
        .slice(0, LISTED)
        .map(({ unitNumber, lastSeenAt }) => ({ unitNumber, lastSeenAt: iso(lastSeenAt) })),
    },
    jobsFailed,
    webhooks: { active: webhooks, failing, givenUp },
    programs: programs.map((p) => ({ ...p, lastUsedAt: p.lastUsedAt.toISOString() })),
    modules,
    features: { on: FEATURE_NAMES.filter((f) => !off.has(f)), off: FEATURE_NAMES.filter((f) => off.has(f)) },
    settings: own,
    brand: { colors: brand?.colors ?? false, logo: brand?.logo ?? false },
    v2Import: run ? { status: run.status, at: run.at.toISOString() } : null,
  };
}

// Who looked and why, for the company's own administrators: the rows that
// tenant.support.look wrote in this company. The operator's own company also
// has the looks at every other one, and those name it as the target.
export async function supportLooks(tx: Pick<Tx, "select">, limit = 100) {
  const rows = await tx
    .select({ at: adminAudit.at, detail: adminAudit.detail })
    .from(adminAudit)
    .where(
      and(
        eq(adminAudit.command, "tenant support look"),
        eq(adminAudit.result, "ok"),
        isNull(adminAudit.target),
      ),
    )
    .orderBy(desc(adminAudit.id))
    .limit(limit);
  return rows.map((r) => ({
    at: r.at.toISOString(),
    by: String(r.detail.by ?? ""),
    reason: String(r.detail.reason ?? ""),
  }));
}
