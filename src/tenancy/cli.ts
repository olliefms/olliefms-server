import { type AuditDraft, audited } from "../cli/audit.js";
import { usage } from "../cli/errors.js";
import { table } from "../cli/output.js";
import type { Command } from "../cli/runner.js";
import { CLOSED_REASONS, type ClosedReason } from "../db/schema/tenant.js";
import { asSystem } from "./context.js";
import {
  addTenant,
  changeTenantStatus,
  closeTenant,
  parseBaseUrl,
  reopenTenant,
  TENANT_NAME_MAX,
} from "./ops.js";
import {
  clearTunable,
  describeTunables,
  parseTunable,
  setInstanceTunablesFrom,
  storeTunable,
  TUNABLE_NAMES,
  type TunableName,
} from "./settings.js";
import { closingOf, closureAudit, stateOf } from "./state.js";
import { listTenants, TENANT_SLUG_RE, type TenantRow } from "./store.js";

// The tenants this instance serves (docs/operations/tenancy.md). Instance-level
// commands: they act on the tenant list, not inside a tenant, and their audit
// rows belong to no tenant. Without a tenancy provider only `default` is ever
// reached over HTTP; the others exist for a provider to serve.

const shown = (t: TenantRow) => ({
  id: t.id,
  slug: t.slug,
  name: t.name,
  status: stateOf(t),
  closing: closingOf(t),
  baseUrl: t.baseUrl,
  createdAt: t.createdAt,
});

function slugArg(value: string | undefined): string {
  if (!value || !TENANT_SLUG_RE.test(value)) {
    throw usage(
      "<slug> must be 1 to 63 lowercase letters, digits and hyphens, not starting or ending with one",
    );
  }
  return value;
}

function baseUrlArg(value: string | undefined): string | null {
  if (value === undefined) return null;
  const url = parseBaseUrl(value);
  if (url === null) throw usage("--base-url must be an https URL with no credentials, query or fragment");
  return url;
}

const list: Command = {
  name: "tenant list",
  synopsis: "",
  summary: "List the tenants this instance serves: slug, name, status and base URL.",
  prepare() {
    return async ({ db }) => {
      const rows = (await listTenants(db)).map(shown);
      return {
        data: { tenants: rows },
        text: table([
          ["SLUG", "STATUS", "NAME", "BASE URL", "ID"],
          ...rows.map((t) => [t.slug, t.status, t.name, t.baseUrl ?? "(PUBLIC_BASE_URL)", t.id]),
        ]),
      };
    };
  },
};

const create: Command = {
  name: "tenant create",
  synopsis: "<slug> --name NAME [--base-url URL]",
  summary:
    "Add a tenant: an empty fleet with no users. Only a tenancy provider (a module) serves it over HTTP; " +
    "without one, use --tenant <slug> with other commands to work in it.",
  args: [1, 1],
  options: { name: { type: "string" }, "base-url": { type: "string" } },
  prepare(input, { config }) {
    const slug = slugArg(input.positionals[0]);
    const name = input.string("name")?.trim();
    if (!name || name.length > TENANT_NAME_MAX)
      throw usage(`--name must be 1 to ${TENANT_NAME_MAX} characters`);
    const baseUrl = baseUrlArg(input.string("base-url"));
    return async ({ db }) => {
      const draft: AuditDraft = { target: slug, detail: { slug, name, baseUrl } };
      // System work: the audit row belongs to no tenant.
      const row = await asSystem(() =>
        audited(db, "tenant create", draft, async (tx) => {
          const made = await addTenant(tx, config, { slug, name, baseUrl });
          Object.assign(draft.detail, { tenantId: made.id });
          return made;
        }),
      );
      return { data: shown(row), text: [`tenant ${row.slug} created (${row.id})`] };
    };
  },
};

const statusCommand = (to: TenantRow["status"]): Command => ({
  name: to === "suspended" ? "tenant suspend" : "tenant resume",
  synopsis: "<slug>",
  summary:
    to === "suspended"
      ? "Suspend a tenant: every request for it is answered 403 tenant-suspended within ten seconds, and its " +
        "jobs wait. Nothing is deleted. The default tenant cannot be suspended."
      : "Resume a suspended tenant: its requests and jobs run again.",
  args: [1, 1],
  prepare(input) {
    const slug = slugArg(input.positionals[0]);
    const command = to === "suspended" ? "tenant suspend" : "tenant resume";
    return async ({ db }) => {
      const draft: AuditDraft = { target: slug, detail: { slug } };
      const row = await asSystem(() =>
        audited(db, command, draft, async (tx) => {
          const { before, after } = await changeTenantStatus(tx, slug, to);
          Object.assign(draft.detail, { tenantId: before.id, previousStatus: before.status });
          return after;
        }),
      );
      return { data: shown(row), text: [`tenant ${row.slug} is ${stateOf(row)}`] };
    };
  },
});

function timeArg(name: string, value: string | undefined): Date | null {
  if (value === undefined) return null;
  // A time with its zone, or a day, which starts at midnight UTC.
  const shape = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
  const at = new Date(value);
  if (!shape.test(value) || Number.isNaN(at.getTime()))
    throw usage(`--${name} must be a day (2027-01-31, from midnight UTC) or a time with its zone`);
  return at;
}

const close: Command = {
  name: "tenant close",
  synopsis: `<slug> --reason ${CLOSED_REASONS.join("|")} [--from TIME] [--records-kept-until TIME]`,
  summary:
    "Close a tenant, now or from a time to come: its people can then only sign in and export its records. " +
    "Nothing is deleted, whatever --records-kept-until says. To lock everyone out, suspend it instead.",
  args: [1, 1],
  options: {
    reason: { type: "string" },
    from: { type: "string" },
    "records-kept-until": { type: "string" },
  },
  prepare(input) {
    const slug = slugArg(input.positionals[0]);
    const reason = input.string("reason");
    if (!(CLOSED_REASONS as readonly (string | undefined)[]).includes(reason))
      throw usage(`--reason must be one of ${CLOSED_REASONS.join(", ")}`);
    const from = timeArg("from", input.string("from"));
    const recordsKeptUntil = timeArg("records-kept-until", input.string("records-kept-until"));
    return async ({ db }) => {
      const draft: AuditDraft = { target: slug, detail: { slug } };
      const row = await asSystem(() =>
        audited(db, "tenant close", draft, async (tx) => {
          const { before, after } = await closeTenant(tx, slug, {
            from,
            reason: reason as ClosedReason,
            recordsKeptUntil,
          });
          Object.assign(draft.detail, closureAudit(before, after));
          return after;
        }),
      );
      const at = row.closedFrom?.toISOString();
      return {
        data: shown(row),
        text: [`tenant ${row.slug} ${stateOf(row) === "active" ? "closes" : "closed"} at ${at}`],
      };
    };
  },
};

const reopen: Command = {
  name: "tenant reopen",
  synopsis: "<slug>",
  summary: "Open a closed tenant again, or call off a closing to come. A suspended one stays suspended.",
  args: [1, 1],
  prepare(input) {
    const slug = slugArg(input.positionals[0]);
    return async ({ db }) => {
      const draft: AuditDraft = { target: slug, detail: { slug } };
      const row = await asSystem(() =>
        audited(db, "tenant reopen", draft, async (tx) => {
          const { before, after } = await reopenTenant(tx, slug);
          Object.assign(draft.detail, closureAudit(before, after));
          return after;
        }),
      );
      return { data: shown(row), text: [`tenant ${row.slug} is ${stateOf(row)}`] };
    };
  },
};

// A tenant's own values for the fleet tunables (src/tenancy/settings.ts).
// These act inside the tenant --tenant (or OLLIE_TENANT) names, the default
// one otherwise, and their audit rows belong to it.
const settingsList: Command = {
  name: "tenant settings list",
  synopsis: "",
  summary: "Show the settings a tenant may set for itself: its own value, if any, and the instance's.",
  prepare(_input, { config }) {
    setInstanceTunablesFrom(config);
    return async ({ db }) => {
      const rows = await describeTunables(db);
      return {
        data: { settings: rows },
        text: table([
          ["SETTING", "TENANT", "INSTANCE"],
          ...rows.map((r) => [r.name, r.value ?? "(instance)", r.instance]),
        ]),
      };
    };
  },
};

const settingsSet: Command = {
  name: "tenant settings set",
  synopsis: "<SETTING> <value>",
  summary:
    "Set a tenant's own value for a setting, over the instance's (environment) value. " +
    `Settings: ${TUNABLE_NAMES.join(", ")}. Every instance uses it within ten seconds.`,
  args: [2, 2],
  prepare(input) {
    const [name = "", raw = ""] = input.positionals;
    const parsed = parseTunable(name, raw);
    if (typeof parsed === "string") throw usage(`${name}: ${parsed}`);
    return async ({ db }) => {
      const draft: AuditDraft = {
        target: parsed.name,
        detail: { setting: parsed.name, value: parsed.stored },
      };
      await audited(db, "tenant settings set", draft, (tx) => storeTunable(tx, parsed.name, parsed.stored));
      return {
        data: { setting: parsed.name, value: parsed.stored },
        text: [`${parsed.name} = ${parsed.stored}`],
      };
    };
  },
};

const settingsUnset: Command = {
  name: "tenant settings unset",
  synopsis: "<SETTING>",
  summary: "Remove a tenant's own value for a setting: the instance's value applies again.",
  args: [1, 1],
  prepare(input) {
    const name = input.positionals[0] ?? "";
    if (!(TUNABLE_NAMES as readonly string[]).includes(name))
      throw usage(`unknown setting; one of ${TUNABLE_NAMES.join(", ")}`);
    const setting = name as TunableName;
    return async ({ db }) => {
      const draft: AuditDraft = { target: setting, detail: { setting } };
      const removed = await audited(db, "tenant settings unset", draft, (tx) => clearTunable(tx, setting));
      return {
        data: { setting, removed },
        text: [removed ? `${setting} now follows the instance` : `${setting} had no tenant value`],
      };
    };
  },
};

export const tenantCommands: readonly Command[] = [
  settingsList,
  settingsSet,
  settingsUnset,
  list,
  create,
  statusCommand("suspended"),
  statusCommand("active"),
  close,
  reopen,
];
