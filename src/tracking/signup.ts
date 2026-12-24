import { createHash, randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { type Config, isEmailAddress } from "../config.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Db } from "../db/client.js";
import { tenantLockPart } from "../db/locks.js";
import { type TrackingUpdateType, trackingWebhook } from "../db/schema/index.js";
import { getBrand } from "../email/brand.js";
import { renderEmail } from "../email/render.js";
import { emailAvailable, emailDomain } from "../email/send.js";
import { queueEmail } from "../email/store.js";
import { Problem } from "../http/problems.js";
import { enqueue } from "../jobs/queue.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { findLoad } from "../loads/store.js";
import { sendWebhook, type WebhookSender } from "../webhooks/send.js";
import { newSecret, signatureHeader } from "../webhooks/sign.js";
import { type Resolver, resolveTarget, WebhookTargetError } from "../webhooks/ssrf.js";
import { addSignupLink, confirmSignup, type LinkRow, renewConfirmation, signupsOf } from "./store.js";
import { createSignupWebhook, type TrackingWebhookRow, trackingPlaces } from "./webhooks.js";

// Sign-up on a tracking link's page (R26 PR 3, Jim 2026-12-18): whoever holds
// an active link may ask for that load's updates by email or webhook, without
// signing in. The link is the invite; the office shares it however it likes.
// Two checks stop a link holder using the server against someone else: an
// email address gets updates only once its owner follows the code mailed to
// it, and a webhook gets them only once its receiver answers a signed check
// with the challenge (the tracking.verify job, delivery lane: no outbound
// call runs in a request). Each sign-up covers the one load and goes when its link is
// revoked (src/tracking/store.ts, revokeSignups).

export const SIGNUP_EMAILS_PER_LINK = 10;
export const CONFIRM_MS = 48 * 3_600_000;
// A second request for the same address within this resends nothing.
export const RESEND_MS = 10 * 60_000;

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
export const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const badInput = (detail: string) => new Problem(400, "validation", "Bad Request", detail);
const conflict = (slug: string, title: string, detail: string) => new Problem(409, slug, title, detail);

type SignupDeps = Pick<AppDeps, "db" | "config">;

// Asks for email updates to address about source's load. Answers the same
// whether a message went or not, so the page tells no one who is signed up.
export async function signUpEmail(deps: SignupDeps, source: LinkRow, address: string): Promise<void> {
  const email = address.trim().toLowerCase();
  if (email.length > 254 || !isEmailAddress(email)) throw badInput("email: must be an email address");
  if (!(await emailAvailable(deps.db, deps.config)))
    throw conflict("email-off", "Email Off", "This carrier does not send email updates");
  await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${tenantLockPart(`tracking.signup:${source.id}`)})`);
    const { links } = await signupsOf(tx, source.id);
    const had = links.find((l) => l.email === email);
    if (had && had.confirmHash === null && had.unsubscribedAt === null) return;
    if (had?.confirmSentAt && Date.now() - had.confirmSentAt.getTime() < RESEND_MS) return;
    if (!had && links.length >= SIGNUP_EMAILS_PER_LINK)
      throw conflict(
        "too-many-signups",
        "Too Many Sign-ups",
        `at most ${SIGNUP_EMAILS_PER_LINK} email addresses may sign up from one tracking link`,
      );
    const code = randomBytes(32).toString("base64url");
    const expires = new Date(Date.now() + CONFIRM_MS);
    let link: LinkRow;
    if (had) {
      await renewConfirmation(tx, had.id, sha256(code), expires);
      link = had;
    } else link = await addSignupLink(tx, source, email, sha256(code), expires);
    const record = await findLoad(tx, source.loadId);
    if (!record) return;
    const brand = await getBrand(tx);
    const url = `${deps.config.publicBaseUrl}/track/${link.token}/confirm/${code}`;
    const name = `load ${record.loadNumber}${record.customerRef ? ` (reference ${record.customerRef})` : ""}`;
    const r = renderEmail(brand, {
      preheader: `Confirm email updates about ${name}.`,
      heading: "Confirm email updates",
      paragraphs: [
        `Someone asked for email updates from ${brand.name} about ${name} to be sent to ${email}.`,
        "Nothing is sent until you confirm. If you did not ask, ignore this email.",
        "The link works for 48 hours.",
      ],
      action: { label: "Confirm updates", url },
      footer: [`Sent by ${brand.name} to ${email}.`],
    });
    await queueEmail(
      tx,
      {
        to: email,
        purpose: "tracking.confirm",
        subject: `Confirm updates about load ${record.loadNumber} from ${brand.name}`,
        text: r.text,
        html: r.html,
        attachments: r.usesLogo ? [{ kind: "brand-logo", cid: "logo" }] : [],
        related: { kind: "load", id: source.loadId },
      },
      emailDomain(deps.config),
    );
  });
}

// True when code confirms link's sign-up.
export function confirmEmail(db: Db, link: LinkRow, code: string): Promise<boolean> {
  if (!CODE_PATTERN.test(code) || link.confirmHash === null) return Promise.resolve(false);
  return confirmSignup(db, link.id, sha256(code));
}

export type SignupWebhookInput = {
  url: string;
  types: TrackingUpdateType[] | null;
  positionMinutes: number | null;
};

export const TRACKING_VERIFY_JOB = "tracking.verify";
const VERIFY_ATTEMPTS = 4;

// Saves the webhook for source's load as pending and queues its check. The
// answer carries the secret, shown this once; updates start when the check
// passes.
export async function signUpWebhook(
  deps: Pick<AppDeps, "db" | "config" | "jobs">,
  source: LinkRow,
  input: SignupWebhookInput,
): Promise<TrackingWebhookRow> {
  const cfg = deps.config.notifications;
  if (!cfg.webhooks)
    throw conflict("webhooks-off", "Webhooks Off", "This carrier does not send webhook updates");
  try {
    await resolveTarget(input.url, {
      allowHttp: cfg.webhookAllowHttp,
      allowedCidrs: cfg.webhookAllowedCidrs,
    });
  } catch (err) {
    if (err instanceof WebhookTargetError) throw badInput(`url: ${err.message}`);
    throw err;
  }
  const hook = await deps.db.transaction(async (tx) => {
    const row = await createSignupWebhook(tx, source, input, newSecret());
    await enqueue(tx, {
      kind: TRACKING_VERIFY_JOB,
      payload: { webhookId: row.id },
      dedupeKey: `${TRACKING_VERIFY_JOB}:${row.id}`,
      concurrency: trackingPlaces(row),
      maxAttempts: VERIFY_ATTEMPTS,
    });
    return row;
  });
  deps.jobs?.wake();
  return hook;
}

export type VerifyDeps = {
  config: Pick<Config, "notifications">;
  send?: WebhookSender;
  resolve?: Resolver;
};

// The check: a signed POST of {type: "tracking.verify", challenge}, which the
// receiver answers with a 2xx and the challenge in its body.
export async function verifySignupWebhook(db: Db, deps: VerifyDeps, webhookId: string): Promise<string> {
  const [hook] = await db.select().from(trackingWebhook).where(eq(trackingWebhook.id, webhookId));
  if (!hook || hook.deletedAt || hook.status !== "pending") return "done";
  const cfg = deps.config.notifications;
  if (!cfg.webhooks) throw new RetryableJobError("webhooks are turned off on this server");
  const challenge = randomBytes(24).toString("base64url");
  const id = `trkverify_${randomBytes(12).toString("hex")}`;
  const body = JSON.stringify({ id, type: "tracking.verify", version: 1, challenge });
  const timestamp = Math.floor(Date.now() / 1000);
  const headers = {
    "user-agent": "olliefms-webhooks/1",
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": signatureHeader([hook.secret], id, timestamp, body),
  };
  let why: string;
  try {
    const target = await resolveTarget(
      hook.url,
      { allowHttp: cfg.webhookAllowHttp, allowedCidrs: cfg.webhookAllowedCidrs },
      deps.resolve,
    );
    const answer = await (deps.send ?? sendWebhook)(target, headers, body);
    if (answer.status >= 200 && answer.status < 300 && answer.snippet.includes(challenge)) {
      await db
        .update(trackingWebhook)
        .set({ status: "active", verifiedAt: new Date(), disabledReason: null })
        .where(and(eq(trackingWebhook.id, hook.id), eq(trackingWebhook.status, "pending")));
      return "verified";
    }
    why =
      answer.status >= 200 && answer.status < 300
        ? "its answer did not contain the challenge"
        : `it answered ${answer.status}`;
  } catch (err) {
    why = err instanceof WebhookTargetError ? `refused target: ${err.message}` : (err as Error).message;
  }
  await db.update(trackingWebhook).set({ disabledReason: why }).where(eq(trackingWebhook.id, hook.id));
  throw new RetryableJobError(`the sign-up check failed: ${why}`);
}

export function trackingVerifyHandler(db: Db, deps: VerifyDeps): JobHandler {
  return {
    kind: TRACKING_VERIFY_JOB,
    outside: { inDemo: "skip" },
    lane: "delivery",
    maxAttempts: VERIFY_ATTEMPTS,
    // About 1, 5 and 25 minutes apart.
    backoff: { baseMs: 60_000, capMs: 30 * 60_000 },
    async run(payload) {
      await verifySignupWebhook(db, deps, String(payload.webhookId));
    },
    async giveUp(payload) {
      // Never verified: gone, so it no longer counts against the link.
      await db
        .update(trackingWebhook)
        .set({ deletedAt: new Date(), status: "disabled", disabledAt: new Date() })
        .where(and(eq(trackingWebhook.id, String(payload.webhookId)), eq(trackingWebhook.status, "pending")));
    },
  };
}
