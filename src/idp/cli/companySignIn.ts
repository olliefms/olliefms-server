import { type AuditDraft, audited } from "../../cli/audit.js";
import type { Command } from "../../cli/runner.js";
import { counts, getCompanySignIn, turnOffCompanySignIn } from "../companySignIn/store.js";

// The host's own look at a company's sign-in server, and its way out when
// nobody can get in: setting one up is the company's, over the admin API.

const show: Command = {
  name: "idp company-sign-in show",
  synopsis: "",
  summary: "Show the company's own sign-in server, never its secret, and how many people are connected.",
  prepare() {
    return async ({ db }) => {
      const row = await getCompanySignIn(db);
      if (!row) return { data: { settings: null }, text: ["the company has no sign-in server of its own"] };
      const settings = {
        name: row.name,
        issuer: row.issuer,
        clientId: row.clientId,
        hasSecret: row.clientSecretSealed !== null,
        enabled: row.enabled,
        required: row.required,
        matchEmail: row.matchEmail,
        recheckDays: row.recheckDays,
        provenAt: row.provenAt?.toISOString() ?? null,
      };
      const { connected, withoutOwnSignIn } = await counts(db);
      return {
        data: { settings, connected, withoutOwnSignIn },
        text: [
          `${row.name}: ${row.issuer}`,
          `client ${row.clientId}, ${settings.hasSecret ? "with a secret" : "no secret"}`,
          row.enabled ? (row.required ? `on, required, every ${row.recheckDays} day(s)` : "on") : "off",
          `${connected} account(s) connected, ${withoutOwnSignIn} without a password or passkey here`,
        ],
      };
    };
  },
};

const off: Command = {
  name: "idp company-sign-in off",
  synopsis: "",
  summary:
    "Turn the company's own sign-in server off: no longer offered or required. Who is connected is kept, " +
    "so an administrator can turn it on again.",
  prepare() {
    return async ({ db }) => {
      const draft: AuditDraft = { target: null, detail: {} };
      const changed = await audited(db, "company sign-in off", draft, (tx) =>
        turnOffCompanySignIn(tx, draft),
      );
      return {
        data: { changed },
        text: [changed ? "off: people sign in here with a password or passkey" : "it was not on"],
      };
    };
  },
};

export const companySignInCommands: readonly Command[] = [show, off];
