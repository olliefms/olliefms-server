import { CHROME_PATH_MAX, getChrome, isChromePath, setChrome } from "../chrome/store.js";
import { type AuditDraft, audited } from "../cli/audit.js";
import { notFound, refused, usage } from "../cli/errors.js";
import { table } from "../cli/output.js";
import type { Command } from "../cli/runner.js";
import { CLOSED_REASONS, type ClosedReason, DELETE_REASONS, type DeleteReason } from "../db/schema/tenant.js";
import { blobStoreFor } from "../documents/blobStore.js";
import { FEATURE_NAMES, type Feature, isFeature } from "../features/catalog.js";
import { describeFeatures, featuresOn, setFeatures } from "../features/store.js";
import { asSystem, DEFAULT_TENANT_ID } from "./context.js";
import {
  beginDeletion,
  deleteFiles,
  deleteRows,
  deletionBlockers,
  filesHeld,
  finishDeletion,
  holdingsOf,
  jobsDone,
} from "./deletion.js";
import {
  addTenant,
  cancelDeletion,
  changeTenantStatus,
  closeTenant,
  parseBaseUrl,
  reopenTenant,
  scheduleDeletion,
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
import { closingOf, closureAudit, deletionAudit, shownState, stateOf } from "./state.js";
import { findTenantBySlug, listTenants, lockTenantBySlug, TENANT_SLUG_RE, type TenantRow } from "./store.js";

// The tenants this instance serves (docs/operations/tenancy.md). Instance-level
// commands: they act on the tenant list, not inside a tenant, and their audit
// rows belong to no tenant. Without a tenancy provider only `default` is ever
// reached over HTTP; the others exist for a provider to serve.

const shown = (t: TenantRow) => ({
  id: t.id,
  slug: t.slug,
  name: t.name,
  status: shownState(t),
  closing: closingOf(t),
  baseUrl: t.baseUrl,
  demo: t.demo,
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
  synopsis: "<slug> --name NAME [--base-url URL] [--demo]",
  summary:
    "Add a tenant: an empty fleet with no users. Only a tenancy provider (a module) serves it over HTTP; " +
    "without one, use --tenant <slug> with other commands to work in it. --demo makes it a demo company, for " +
    "made-up records only (demo code create); no company can be made a demo later, nor a demo a real one.",
  args: [1, 1],
  options: { name: { type: "string" }, "base-url": { type: "string" }, demo: { type: "boolean" } },
  prepare(input, { config }) {
    const slug = slugArg(input.positionals[0]);
    const name = input.string("name")?.trim();
    if (!name || name.length > TENANT_NAME_MAX)
      throw usage(`--name must be 1 to ${TENANT_NAME_MAX} characters`);
    const baseUrl = baseUrlArg(input.string("base-url"));
    const demo = input.flag("demo");
    return async ({ db }) => {
      const draft: AuditDraft = { target: slug, detail: { slug, name, baseUrl, demo } };
      // System work: the audit row belongs to no tenant.
      const row = await asSystem(() =>
        audited(db, "tenant create", draft, async (tx) => {
          const made = await addTenant(tx, config, { slug, name, baseUrl, demo });
          Object.assign(draft.detail, { tenantId: made.id });
          return made;
        }),
      );
      return { data: shown(row), text: [`${demo ? "demo " : ""}tenant ${row.slug} created (${row.id})`] };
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
    "Nothing is deleted by it, nor when --records-kept-until comes. To lock everyone out, suspend it instead.",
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

const deletionSchedule: Command = {
  name: "tenant deletion schedule",
  synopsis: `<slug> --reason ${DELETE_REASONS.join("|")} [--after TIME]`,
  summary:
    "Say from when a closed tenant may be deleted. Its owners are warned by email two weeks and three days " +
    "before. Nothing is deleted then either: that takes tenant delete. Opening the tenant calls it off.",
  args: [1, 1],
  options: { reason: { type: "string" }, after: { type: "string" } },
  prepare(input) {
    const slug = slugArg(input.positionals[0]);
    const reason = input.string("reason");
    if (!(DELETE_REASONS as readonly (string | undefined)[]).includes(reason))
      throw usage(`--reason must be one of ${DELETE_REASONS.join(", ")}`);
    const after = timeArg("after", input.string("after"));
    return async ({ db }) => {
      const draft: AuditDraft = { target: slug, detail: { slug } };
      const row = await asSystem(() =>
        audited(db, "tenant deletion schedule", draft, async (tx) => {
          const done = await scheduleDeletion(tx, slug, { reason: reason as DeleteReason, after });
          Object.assign(draft.detail, deletionAudit(done.before, done.after));
          return done.after;
        }),
      );
      const at = row.deleteAfter?.toISOString();
      return {
        data: shown(row),
        text: [
          `tenant ${row.slug} may be deleted from ${at}`,
          "nothing is deleted until tenant delete is run",
        ],
      };
    };
  },
};

const deletionCancel: Command = {
  name: "tenant deletion cancel",
  synopsis: "<slug>",
  summary: "Call off a deletion that is scheduled. The tenant stays closed, with its records.",
  args: [1, 1],
  prepare(input) {
    const slug = slugArg(input.positionals[0]);
    return async ({ db }) => {
      const draft: AuditDraft = { target: slug, detail: { slug } };
      const row = await asSystem(() =>
        audited(db, "tenant deletion cancel", draft, async (tx) => {
          const done = await cancelDeletion(tx, slug);
          Object.assign(draft.detail, deletionAudit(done.before, done.after));
          return done.after;
        }),
      );
      return { data: shown(row), text: [`no deletion of tenant ${row.slug} is scheduled`] };
    };
  },
};

// Every process trusts a tenant's row for ten seconds (src/tenancy/service.ts):
// after this, none serves the deleted one, so nothing is written behind the
// deletion's back.
const SETTLE_MS = 12_000;

const missingFiles = (n: number): string[] =>
  n === 0
    ? []
    : [
        `${n} of its files are not in the document store: check that DOCUMENT_STORE and its settings are the ` +
          "server's, or accept it with --allow-missing-files",
      ];

const remove: Command = {
  name: "tenant delete",
  synopsis: "<slug> [--confirm <slug>] [--told-on DAY] [--allow-missing-files]",
  summary:
    "Delete a closed tenant for good: every row and every file. Without --confirm it is a trial run that " +
    "counts what it has and says what stands in the way. It refuses until the scheduled time has come and " +
    "its owners were warned a week before; --told-on says when you told them yourself instead. Safe to run " +
    "again after a failure. Only the slug and the audit rows stay.",
  args: [1, 1],
  options: {
    confirm: { type: "string" },
    "told-on": { type: "string" },
    "allow-missing-files": { type: "boolean" },
  },
  prepare(input, { config }) {
    const slug = slugArg(input.positionals[0]);
    const confirm = input.string("confirm");
    if (confirm !== undefined && confirm !== slug) throw usage("--confirm must repeat the tenant's slug");
    const toldOn = timeArg("told-on", input.string("told-on"));
    const allowMissing = input.flag("allow-missing-files");
    return async ({ db }) => {
      const store = blobStoreFor(config.documents);
      if (confirm === undefined) {
        const row = await findTenantBySlug(db, slug);
        if (!row) throw notFound("no_such_tenant", "no such tenant");
        const blockers = deletionBlockers(row, toldOn);
        if (row.id === DEFAULT_TENANT_ID) throw refused("default-tenant", blockers[0] ?? "");
        const has = await holdingsOf(db, store, row.id);
        if (!allowMissing) blockers.push(...missingFiles(has.missing));
        const total = has.tables.reduce((n, t) => n + t.rows, 0);
        return {
          data: { dryRun: true, tenant: shown(row), blockers, ...has },
          text: [
            `trial run: nothing was deleted from tenant ${slug} (${row.name}, ${shownState(row)})`,
            `it has ${total} rows in ${has.tables.length} tables, and ${has.files} files`,
            ...table([["TABLE", "ROWS"], ...has.tables.map((t) => [t.table, String(t.rows)])]),
            ...(blockers.length
              ? ["it can't be deleted now:", ...blockers.map((b) => `- ${b}`)]
              : [`to delete it for good: olliefms tenant delete ${slug} --confirm ${slug}`]),
          ],
        };
      }
      const begun: AuditDraft = { target: slug, detail: { slug } };
      const id = await asSystem(() =>
        audited(db, "tenant delete", begun, async (tx) => {
          const row = await lockTenantBySlug(tx, slug);
          if (!row) throw notFound("no_such_tenant", "no such tenant");
          const blockers = deletionBlockers(row, toldOn);
          if (blockers.length === 0 && !allowMissing) {
            const files = await filesHeld(db, store, row.id);
            // Taken up again, some may be gone already; all of them means the
            // wrong store, as far as anyone can tell.
            if (row.deletedAt === null || files.missing === files.recorded)
              blockers.push(...missingFiles(files.missing));
          }
          if (blockers.length) throw refused("not-deletable", blockers.join("; "));
          Object.assign(begun.detail, {
            tenantId: row.id,
            reason: row.deleteReason ?? undefined,
            after: row.deleteAfter?.toISOString(),
            closedFrom: row.closedFrom?.toISOString(),
            noticedAt: row.deleteNoticedAt?.toISOString(),
            toldOn: toldOn?.toISOString(),
            again: row.deletedAt === null ? undefined : true,
          });
          await beginDeletion(tx, row);
          return row.id;
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      await jobsDone(db, id);
      // The files first: until they are gone the rows say which there were.
      const files = await deleteFiles(store, id);
      const rows = await deleteRows(db, id);
      const done: AuditDraft = { target: slug, detail: { slug, tenantId: id, ...rows, files } };
      await asSystem(() => audited(db, "tenant delete finish", done, (tx) => finishDeletion(tx, id)));
      return {
        data: { dryRun: false, slug, tenantId: id, ...rows, files },
        text: [
          `tenant ${slug} is deleted: ${rows.rows} rows from ${rows.tables} tables, and ${files} files`,
          "backups of the database and the document store keep them until they expire",
        ],
      };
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

// Which features the tenant uses (src/features/). Like the settings, inside the
// tenant --tenant names.
const featuresList: Command = {
  name: "tenant features list",
  synopsis: "",
  summary: "Show the features a tenant can switch off: whether each is on, and what is unfinished in it.",
  prepare() {
    return async ({ db }) => {
      const rows = await describeFeatures(db);
      return {
        data: { features: rows },
        text: table([
          ["FEATURE", "ON", "NEEDS", "UNFINISHED"],
          ...rows.map((r) => [
            r.name,
            r.on ? "on" : "off",
            r.needs.join(", "),
            r.unfinished.map((u) => `${u.what} ${u.count}`).join(", "),
          ]),
        ]),
      };
    };
  },
};

const featuresSet: Command = {
  name: "tenant features set",
  synopsis: "<feature>=on|off ...",
  summary:
    "Switch features of a tenant off, or on again, all or none. Nothing is deleted. " +
    `Features: ${FEATURE_NAMES.join(", ")}.`,
  args: [1, FEATURE_NAMES.length],
  prepare(input) {
    const patch: Partial<Record<Feature, boolean>> = {};
    for (const given of input.positionals) {
      const [name = "", value, ...more] = given.split("=");
      if (!isFeature(name)) throw usage(`unknown feature; one of ${FEATURE_NAMES.join(", ")}`);
      if (more.length || (value !== "on" && value !== "off"))
        throw usage(`${name}: give ${name}=on or ${name}=off`);
      if (patch[name] !== undefined) throw usage(`${name} is given twice`);
      patch[name] = value === "on";
    }
    const named = FEATURE_NAMES.filter((f) => patch[f] !== undefined);
    return async ({ db }) => {
      // One audit row for the command: the features it names.
      const draft: AuditDraft = {
        target: named.join(" "),
        detail: { features: Object.fromEntries(named.map((f) => [f, patch[f]])) },
      };
      const off = await audited(db, "tenant features set", draft, (tx) => setFeatures(tx, patch));
      return {
        data: { on: featuresOn(off), off: [...off.keys()] },
        text: named.map((f) => `${f} is ${off.has(f) ? "off" : "on"}`),
      };
    };
  },
};

// Which chrome module draws the tenant's office app (src/chrome/). It is code, so
// the operator names it, once reviewed; the company's administrators switch it.
const chromeShow: Command = {
  name: "tenant chrome show",
  synopsis: "",
  summary: "Show the chrome module set for a tenant, and whether its administrators have it on.",
  prepare() {
    return async ({ db }) => {
      const chrome = await getChrome(db);
      return { data: { chrome }, text: [chrome ? `${chrome.path} is ${chrome.on ? "on" : "off"}` : "none"] };
    };
  },
};

const chromeSet: Command = {
  name: "tenant chrome set",
  synopsis: "<path>",
  summary:
    "Set the chrome module that draws a tenant's menu and bars. It is on unless its administrators switched the " +
    "last one off. The path is its description's " +
    "on the office app's host, such as /extensions/acme/2/chrome.json.",
  args: [1, 1],
  prepare(input) {
    const path = input.positionals[0] ?? "";
    if (!isChromePath(path))
      throw usage(
        "give the path of a .json file in a folder under /extensions/, in lowercase and at most " +
          `${CHROME_PATH_MAX} characters, such as /extensions/acme/2/chrome.json`,
      );
    return async ({ db }) => {
      const draft: AuditDraft = { target: path, detail: { path } };
      const chrome = await audited(db, "tenant chrome set", draft, (tx) => setChrome(tx, path));
      const off = `${path} is set, and off: the company's administrators switched theirs off`;
      return { data: { chrome }, text: [chrome?.on ? `${path} is on` : off] };
    };
  },
};

const chromeRemove: Command = {
  name: "tenant chrome remove",
  synopsis: "",
  summary: "Take a tenant's chrome module away: the office app shows its standard layout.",
  prepare() {
    return async ({ db }) => {
      const draft: AuditDraft = { target: null, detail: {} };
      const was = await audited(db, "tenant chrome remove", draft, async (tx) => {
        const before = await getChrome(tx);
        await setChrome(tx, null);
        draft.detail.changed = before !== null;
        return before;
      });
      return {
        data: { removed: was?.path ?? null },
        text: [was ? `${was.path} is removed` : "there was none"],
      };
    };
  },
};

export const tenantCommands: readonly Command[] = [
  chromeShow,
  chromeSet,
  chromeRemove,
  featuresList,
  featuresSet,
  settingsList,
  settingsSet,
  settingsUnset,
  list,
  create,
  statusCommand("suspended"),
  statusCommand("active"),
  close,
  reopen,
  deletionSchedule,
  deletionCancel,
  remove,
];
