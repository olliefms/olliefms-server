import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import type { BuiltinAccounts } from "../core/auth/public.js";
import type { Db, Tx } from "../db/client.js";
import { tenant } from "../db/schema/index.js";
import { getBrand } from "../email/brand.js";
import { renderEmail } from "../email/render.js";
import { emailAvailable, emailDomain } from "../email/send.js";
import { queueEmail } from "../email/store.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { asSystem, runInTenant } from "./context.js";
import { DAY_MS, DELETION_EMAIL, NOTICE_DAYS } from "./deletion.js";
import { stateOf } from "./state.js";
import type { TenantRow } from "./store.js";
import { TENANT_PLACEHOLDER } from "./urls.js";

// The tenancy.deletion-notices job: warns the owners of a closed company whose
// deletion is scheduled, two weeks before and again three days before. It
// deletes nothing. When no email can go out the notice stays unsent, and
// `olliefms tenant delete` refuses until the operator says how the company was
// told (src/tenancy/deletion.ts).

export const DELETION_NOTICES_JOB = "tenancy.deletion-notices";
const HOUR_MS = 3_600_000;
const FIRST_DAYS = 14;
const LAST_DAYS = 3;

type NoticeConfig = Pick<Config, "email" | "publicBaseUrl" | "accountUrl">;

export const queueDeletionNotices = (db: Db, runAfter = new Date()) =>
  asSystem(() =>
    enqueue(db, { kind: DELETION_NOTICES_JOB, dedupeKey: DELETION_NOTICES_JOB, maxAttempts: 5, runAfter }),
  );

// Which warning is due now, if any.
export function noticeDue(t: TenantRow, now: number): "first" | "last" | null {
  if (t.deleteAfter === null || stateOf(t, now) !== "closed") return null;
  const left = t.deleteAfter.getTime() - now;
  if (t.deleteNoticedAt === null) return left <= FIRST_DAYS * DAY_MS ? "first" : null;
  if (t.deleteRemindedAt !== null || left > LAST_DAYS * DAY_MS) return null;
  return now - t.deleteNoticedAt.getTime() >= DAY_MS ? "last" : null;
}

// Never sooner than a week after the first warning: whoever is told a day has
// that long, also when email was off until now.
const promised = (t: TenantRow, after: Date, now: number) =>
  t.deleteNoticedAt === null ? new Date(Math.max(after.getTime(), now + NOTICE_DAYS * DAY_MS)) : after;

const day = (d: Date) =>
  d.toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });

async function warn(
  tx: Tx,
  config: NoticeConfig,
  owners: readonly string[],
  t: TenantRow,
  after: Date,
  last: boolean,
): Promise<boolean> {
  const brand = await getBrand(tx);
  const on = day(after);
  const account = config.accountUrl?.replaceAll(TENANT_PLACEHOLDER, t.slug);
  const why =
    t.deleteReason === "requested"
      ? "Someone at your company asked us to delete its records."
      : "Your company's account has been closed for as long as we keep its records.";
  const r = renderEmail(brand, {
    preheader: `The records of ${t.name} are deleted for good from ${on}.`,
    heading: last ? "Your records will be deleted in a few days" : "Your records will be deleted",
    paragraphs: [
      `${why} From ${on} (UTC) we delete everything ${t.name} has here: loads, trips, invoices, pay, ` +
        "documents and accounts. This can't be undone.",
      `Until then an owner can sign in and export the records${t.baseUrl ? ` at ${t.baseUrl}` : ""}. ` +
        "Copy whatever the law requires you to keep for longer.",
      account
        ? "To keep the records, switch the account back on before that day. If nobody at your company asked for this, contact us at once."
        : "To keep the records, contact us before that day, also if nobody at your company asked for this.",
    ],
    ...(account ? { action: { label: "Open your account", url: account } } : {}),
    footer: [`You get this because you are an owner of ${t.name}.`],
  });
  let queued = 0;
  for (const to of owners) {
    const row = await queueEmail(
      tx,
      {
        to,
        purpose: DELETION_EMAIL,
        subject: `${t.name}: your records will be deleted from ${on}`,
        text: r.text,
        html: r.html,
        attachments: r.usesLogo ? [{ kind: "brand-logo", cid: "logo" }] : [],
      },
      emailDomain(config),
    );
    if (row.status === "queued") queued += 1;
  }
  return queued > 0;
}

type Deps = {
  config: NoticeConfig & { modules: { secretKey: Buffer | null } };
  // Knows the owners. With an outside identity provider nobody here does.
  builtin?: Pick<BuiltinAccounts, "ownerAddresses"> | undefined;
};

export async function sendDeletionNotices(db: Db, deps: Deps, now = Date.now()): Promise<number> {
  const { config, builtin } = deps;
  const scheduled = await db
    .select({ id: tenant.id, slug: tenant.slug, deletedAt: tenant.deletedAt })
    .from(tenant)
    .where(and(isNotNull(tenant.deleteAfter), isNull(tenant.deletionFinishedAt)));
  let sent = 0;
  for (const { id, slug, deletedAt } of scheduled) {
    if (deletedAt !== null) {
      if (now - deletedAt.getTime() > HOUR_MS)
        console.warn(
          `tenant ${slug}: its deletion was begun and not finished; run olliefms tenant delete again`,
        );
      continue;
    }
    // One company's trouble must not keep the others from being warned.
    try {
      await runInTenant(id, () =>
        db.transaction(async (tx) => {
          const [t] = await tx.select().from(tenant).where(eq(tenant.id, id)).for("no key update");
          const due = t && noticeDue(t, now);
          if (!due || t.deleteAfter === null || !builtin || !(await emailAvailable(tx, config))) return;
          const after = promised(t, t.deleteAfter, now);
          const owners = await builtin.ownerAddresses(tx);
          if (!(await warn(tx, config, owners, t, after, due === "last"))) return;
          // The transaction's own time, which its messages have as created_at.
          await tx
            .update(tenant)
            .set(
              due === "first"
                ? { deleteNoticedAt: sql`now()`, deleteAfter: after }
                : { deleteRemindedAt: sql`now()` },
            )
            .where(eq(tenant.id, id));
          sent += 1;
        }),
      );
    } catch (err) {
      console.error(`tenant ${slug}: its owners could not be warned of its deletion`, err);
    }
  }
  return sent;
}

export function deletionNoticesHandler(db: Db, deps: Deps, wake?: () => void): JobHandler {
  return {
    kind: DELETION_NOTICES_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: HOUR_MS },
    async run() {
      if ((await sendDeletionNotices(db, deps)) > 0) wake?.();
      await queueDeletionNotices(db, new Date(Date.now() + HOUR_MS));
    },
  };
}
