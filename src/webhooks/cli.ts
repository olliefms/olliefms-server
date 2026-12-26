import { UUID_RE } from "../cli/args.js";
import { type AuditDraft, audited } from "../cli/audit.js";
import { notFound, usage } from "../cli/errors.js";
import { table } from "../cli/output.js";
import type { Command } from "../cli/runner.js";
import { rotateVapidKeys } from "../push/keys.js";
import { asSystem } from "../tenancy/context.js";
import { listWebhooks, updateWebhook } from "./store.js";

// Admin commands for outbound delivery (R25): list and turn off webhooks, and
// replace the Web Push key. Writes are audited.

const PAGE = 1000;

const list: Command = {
  name: "webhook list",
  synopsis: "[--disabled]",
  summary:
    "List every webhook (never its secret): owner, URL, on or off and why, last success and failures in a " +
    "row. --disabled lists only those turned off.",
  options: { disabled: { type: "boolean" } },
  prepare(input) {
    const onlyOff = input.flag("disabled");
    return async ({ db }) => {
      const rows = (await listWebhooks(db, { limit: PAGE })).rows.filter(
        (r) => !onlyOff || r.status !== "active",
      );
      const data = rows.map((r) => ({
        id: r.id,
        principalId: r.principalId,
        url: r.url,
        status: r.status,
        disabledReason: r.disabledReason,
        lastSuccessAt: r.lastSuccessAt,
        failedInRow: r.failedInRow,
      }));
      return {
        data: { webhooks: data },
        text: data.length
          ? table([
              ["ID", "OWNER", "STATUS", "FAILED", "LAST SUCCESS", "URL"],
              ...data.map((r) => [
                r.id,
                r.principalId,
                r.status === "active" ? "on" : `off (${r.disabledReason ?? ""})`,
                String(r.failedInRow),
                r.lastSuccessAt?.toISOString() ?? "never",
                r.url,
              ]),
            ])
          : ["no webhooks"],
      };
    };
  },
};

const disable: Command = {
  name: "webhook disable",
  synopsis: "<webhook>",
  summary:
    "Turn a webhook off: nothing more is sent to it. Its owner can turn it back on, which resends what it " +
    "missed in the last three days.",
  args: [1, 1],
  prepare(input) {
    const raw = input.positionals[0];
    if (raw === undefined || !UUID_RE.test(raw)) throw usage("<webhook> must be a webhook id");
    const id = raw.toLowerCase();
    return async ({ db }) => {
      const draft: AuditDraft = { target: id, detail: { webhookId: id } };
      const done = await audited(db, "webhook disable", draft, async (tx) => {
        const row = await updateWebhook(
          tx,
          id,
          { enabled: false, disabledReason: "turned off by an administrator" },
          () => true,
        );
        if (!row) throw notFound("webhook-not-found", "no such webhook");
        Object.assign(draft.detail, { principalId: row.principalId, url: row.url, changed: true });
        return row;
      });
      return {
        data: { id: done.id, status: done.status, disabledReason: done.disabledReason },
        text: [`webhook ${done.id} is off (${done.disabledReason ?? ""})`],
      };
    };
  },
};

const rotateKey: Command = {
  name: "push rotate-key",
  synopsis: "",
  summary:
    "Replace the server's Web Push (VAPID) key pair and drop every push subscription: browsers must " +
    "subscribe again with the new public key. For a key that leaked.",
  prepare() {
    return async ({ db }) => {
      const draft: AuditDraft = { target: "vapid_keys", detail: {} };
      // The key pair is the instance's, so every tenant's subscriptions go
      // with it, not only the tenant the command runs in: system work.
      const done = await asSystem(() =>
        audited(db, "push rotate-key", draft, async (tx) => {
          const result = await rotateVapidKeys(tx);
          Object.assign(draft.detail, { dropped: result.dropped });
          return result;
        }),
      );
      return {
        data: { publicKey: done.keys.publicKey, dropped: done.dropped },
        text: [`new public key: ${done.keys.publicKey}`, `push subscriptions dropped: ${done.dropped}`],
      };
    };
  },
};

export const deliveryCommands: readonly Command[] = [list, disable, rotateKey];
