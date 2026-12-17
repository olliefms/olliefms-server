import { type AuditDraft, audited } from "../cli/audit.js";
import { usage } from "../cli/errors.js";
import type { Command } from "../cli/runner.js";
import { isEmailAddress } from "../config.js";
import { getBrand } from "./brand.js";
import { renderEmail } from "./render.js";
import { emailAvailable, emailDomain } from "./send.js";
import { clearTenantSmtp, getTenantSmtp, presentTenantSmtp } from "./settings.js";
import { queueEmail } from "./store.js";

// The operator's email commands (docs/operations/email-and-branding.md), in
// one tenant (`default`, or --tenant). A tenant's admin sets its own SMTP
// server and brand through the API; these are for support.

const show: Command = {
  name: "email show",
  synopsis: "",
  summary:
    "Show how a tenant sends email: the server's default, or its own SMTP server (never the password).",
  prepare(_input, { config }) {
    return async ({ db }) => {
      const own = config.email.tenantSmtp ? await getTenantSmtp(db) : null;
      const brand = await getBrand(db);
      const data = {
        available: await emailAvailable(db, config),
        serverProvider: config.email.provider,
        serverFrom: config.email.from,
        own: own ? presentTenantSmtp(own) : null,
        sendsAs: { name: brand.name, replyTo: brand.replyTo },
      };
      return {
        data,
        text: [
          `available: ${data.available ? "yes" : "no"}`,
          `server: ${config.email.provider}${config.email.from ? ` from ${config.email.from}` : ""}`,
          own
            ? `own SMTP: ${own.host}:${own.port} (${own.tls}) from ${own.fromAddress}`
            : "own SMTP: none (uses the server's)",
          `sends as: ${brand.name}${brand.replyTo ? `, replies to ${brand.replyTo}` : ""}`,
        ],
      };
    };
  },
};

const test: Command = {
  name: "email test",
  synopsis: "--to ADDRESS",
  summary:
    "Queue a test message to ADDRESS from a tenant; `olliefms email show` and the log show the result.",
  options: { to: { type: "string" } },
  prepare(input, { config }) {
    const to = input.string("to");
    if (!to || !isEmailAddress(to)) throw usage("--to must be an email address");
    return async ({ db }) => {
      const row = await db.transaction(async (tx) => {
        const brand = await getBrand(tx);
        const r = renderEmail(brand, {
          heading: "Test message",
          paragraphs: [`This is a test message from ${brand.name}, sent by the server operator.`],
          footer: ["Sent because the server's operator asked for a test message."],
        });
        return queueEmail(
          tx,
          {
            to,
            purpose: "test",
            subject: `Test message from ${brand.name}`,
            text: r.text,
            html: r.html,
            attachments: r.usesLogo ? [{ kind: "brand-logo", cid: "logo" }] : [],
          },
          emailDomain(config),
        );
      });
      return {
        data: { messageId: row.id, status: row.status },
        text: [`queued ${row.id} (${row.status})`],
      };
    };
  },
};

const unset: Command = {
  name: "email smtp unset",
  synopsis: "",
  summary: "Remove a tenant's own SMTP server: it sends through the server's default again.",
  prepare() {
    return async ({ db }) => {
      const draft: AuditDraft = { target: null, detail: {} };
      const changed = await audited(db, "email smtp unset", draft, async (tx) => {
        const out = await clearTenantSmtp(tx);
        draft.detail.changed = out;
        return out;
      });
      return {
        data: { changed },
        text: [
          changed
            ? "removed: the tenant uses the server's SMTP again"
            : "the tenant had no SMTP server of its own",
        ],
      };
    };
  },
};

export const emailCommands: readonly Command[] = [show, test, unset];
