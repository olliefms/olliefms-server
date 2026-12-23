import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import { tenant } from "../db/schema/index.js";
import { getBrand } from "../email/brand.js";
import { renderEmail } from "../email/render.js";
import { emailAvailable, emailDomain } from "../email/send.js";
import { queueEmail } from "../email/store.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { asSystem, runInTenant } from "./context.js";
import { DAY_MS, DELETION_EMAIL, ownerAddresses } from "./deletion.js";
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

const day = (d: Date) =>
  d.toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });

async function warn(tx: Tx, config: NoticeConfig, t: TenantRow, last: boolean): Promise<boolean> {
  if (t.deleteAfter === null) return false;
  const brand = await getBrand(tx);
  const on = day(t.deleteAfter);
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
  for (const to of await ownerAddresses(tx)) {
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

export async function sendDeletionNotices(
  db: Db,
  config: NoticeConfig & { modules: { secretKey: Buffer | null } },
  now = Date.now(),
): Promise<number> {
  const scheduled = await db
    .select({ id: tenant.id })
    .from(tenant)
    .where(and(isNotNull(tenant.deleteAfter), isNull(tenant.deletedAt)));
  let sent = 0;
  for (const { id } of scheduled) {
    await runInTenant(id, () =>
      db.transaction(async (tx) => {
        const [t] = await tx.select().from(tenant).where(eq(tenant.id, id)).for("no key update");
        const due = t && noticeDue(t, now);
        if (!due || !(await emailAvailable(tx, config))) return;
        if (!(await warn(tx, config, t, due === "last"))) return;
        const at = new Date(now);
        await tx
          .update(tenant)
          .set(due === "first" ? { deleteNoticedAt: at } : { deleteRemindedAt: at })
          .where(eq(tenant.id, id));
        sent += 1;
      }),
    );
  }
  return sent;
}

export function deletionNoticesHandler(
  db: Db,
  config: NoticeConfig & { modules: { secretKey: Buffer | null } },
  wake?: () => void,
): JobHandler {
  return {
    kind: DELETION_NOTICES_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: HOUR_MS },
    async run() {
      if ((await sendDeletionNotices(db, config)) > 0) wake?.();
      await queueDeletionNotices(db, new Date(Date.now() + HOUR_MS));
    },
  };
}
