import { type AuditDraft, audited } from "../cli/audit.js";
import { notFound, refused, usage } from "../cli/errors.js";
import { table } from "../cli/output.js";
import type { Command } from "../cli/runner.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { asSystem, DEFAULT_TENANT_ID } from "./context.js";
import {
  createTenant,
  findTenantBySlug,
  listTenants,
  setTenantStatus,
  TENANT_SLUG_RE,
  type TenantRow,
} from "./store.js";

// The tenants this instance serves (docs/operations/tenancy.md). Instance-level
// commands: they act on the tenant list, not inside a tenant, and their audit
// rows belong to no tenant. Without a tenancy provider only `default` is ever
// reached over HTTP; the others exist for a provider to serve.

const NAME_MAX = 200;

const shown = (t: TenantRow) => ({
  id: t.id,
  slug: t.slug,
  name: t.name,
  status: t.status,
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
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw usage("--base-url must be an https URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw usage("--base-url must be an https URL with no credentials, query or fragment");
  }
  return url.toString().replace(/\/$/, "");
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
  prepare(input) {
    const slug = slugArg(input.positionals[0]);
    const name = input.string("name")?.trim();
    if (!name || name.length > NAME_MAX) throw usage(`--name must be 1 to ${NAME_MAX} characters`);
    const baseUrl = baseUrlArg(input.string("base-url"));
    return async ({ db }) => {
      const draft: AuditDraft = { target: slug, detail: { slug, name, baseUrl } };
      // System work: the audit row belongs to no tenant.
      const row = await asSystem(() =>
        audited(db, "tenant create", draft, async (tx) => {
          if (await findTenantBySlug(tx, slug)) throw refused("tenant-exists", "a tenant has that slug");
          let made: TenantRow;
          try {
            made = await createTenant(tx, { slug, name, baseUrl });
          } catch (err) {
            if (pgErrorOf(err).code === UNIQUE_VIOLATION)
              throw refused("tenant-exists", "a tenant has that slug");
            throw err;
          }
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
          const found = await findTenantBySlug(tx, slug);
          if (!found) throw notFound("no_such_tenant", "no such tenant");
          if (to === "suspended" && found.id === DEFAULT_TENANT_ID) {
            throw refused("default-tenant", "the default tenant cannot be suspended");
          }
          Object.assign(draft.detail, { tenantId: found.id, previousStatus: found.status });
          return (await setTenantStatus(tx, found.id, to)) ?? found;
        }),
      );
      return { data: shown(row), text: [`tenant ${row.slug} is ${row.status}`] };
    };
  },
});

export const tenantCommands: readonly Command[] = [
  list,
  create,
  statusCommand("suspended"),
  statusCommand("active"),
];
