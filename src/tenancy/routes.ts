import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { UNSAFE_NAME } from "../cli/args.js";
import { type AuditDraft, apiActor, recordAudit } from "../cli/audit.js";
import { refused } from "../cli/errors.js";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { CLOSED_REASONS, DELETE_REASONS } from "../db/schema/tenant.js";
import { FEATURE_NAMES } from "../features/catalog.js";
import { FeaturesIn } from "../features/fields.js";
import { type FeaturesPatch, setFeatures } from "../features/store.js";
import { problemResponse, singleLine } from "../http/fields.js";
import { refuseIdempotencyKey } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { notFound, Problem } from "../http/problems.js";
import { UUID_RE } from "../ids.js";
import { classifyRoute } from "../policy/credentials.js";
import { trucksThatRan } from "../trips/activity.js";
import { type AuditEntry, administrator, adminWriter } from "./adminWrite.js";
import { DEFAULT_TENANT_ID } from "./context.js";
import {
  addTenant,
  cancelDeletion,
  changeTenantStatus,
  closeTenant,
  DELETE_LEAD_DAYS,
  invitableTenant,
  parseBaseUrl,
  reopenTenant,
  scheduleDeletion,
  TENANT_NAME_MAX,
} from "./ops.js";
import {
  clearTunable,
  describeTunables,
  forgetTunables,
  parseTunable,
  storeTunable,
  TENANT_TUNABLES,
  TUNABLE_NAMES,
  type TunableName,
} from "./settings.js";
import { closingOf, closureAudit, deletionAudit, shownState } from "./state.js";
import { findTenantBySlug, pageTenants, TENANT_SLUG_RE, type TenantRow } from "./store.js";
import { EMAIL_PROBLEMS, supportLooks, supportView } from "./supportView.js";
import { noteTenant } from "./urls.js";
import { inTenantOf } from "./within.js";

// The two sides of administration (docs/operations/operator-access.md):
//
// - a company's own fleet settings, /v1/settings/fleet, for its administrator
//   (system:admin), who reaches that tenant only;
// - the list of tenants, /v1/instance/tenants, for the server's operator
//   (the instance:* scopes), who reaches every tenant's entry here and no
//   tenant's records; with instance:support also how a tenant is set up.
//
// The operator's scopes count only in the default tenant (scopesHere), so these
// routes answer 403 on any other tenant's address. The tenant table has no
// row-level security, so nothing here runs as the system. Writes judge the
// caller's authority now and write an admin_audit row (os_user "(api)") in the
// caller's own tenant, under the CLI's command names, and never an event.

const FleetSetting = z
  .object({
    name: z.enum(TUNABLE_NAMES as [TunableName, ...TunableName[]]),
    summary: z.string(),
    own: z.string().nullable().openapi({ description: "The company's own value; null follows the server's" }),
    server: z.string().openapi({ description: "The server's value" }),
    effective: z.string().openapi({ description: "The value in use: own, else the server's" }),
  })
  .openapi("FleetSetting");
const FleetSettings = z.object({ settings: z.array(FleetSetting) });

const FleetSettingsPatch = z
  .object(
    Object.fromEntries(
      TUNABLE_NAMES.map((name) => [
        name,
        z
          .string()
          .max(200)
          .nullable()
          .optional()
          .openapi({
            description: `${TENANT_TUNABLES[name].summary}. null follows the server's value again`,
          }),
      ]),
    ) as Record<TunableName, z.ZodOptional<z.ZodNullable<z.ZodString>>>,
  )
  .strict()
  .openapi("FleetSettingsPatch");

const Closing = z.object({
  from: z.string().datetime(),
  reason: z.enum(CLOSED_REASONS),
  recordsKeptUntil: z.string().datetime().nullable(),
  deletion: z
    .object({ after: z.string().datetime(), reason: z.enum(DELETE_REASONS) })
    .nullable()
    .openapi({
      description:
        "Its records are deleted for good on or after this time, unless the account is switched back on " +
        "first. requested: the company asked; year-over: the time they were kept is over. null: not planned",
    }),
});

const DeletionInput = z
  .object({
    reason: z.enum(DELETE_REASONS).openapi({
      description: "requested: the company asked for it. year-over: the time its records were kept is over",
    }),
    after: z
      .string()
      .datetime({ offset: true })
      .optional()
      .openapi({
        description:
          `From when it may be deleted, at least ${DELETE_LEAD_DAYS} days ahead, and for year-over not before ` +
          "recordsKeptUntil. Left out: the soonest allowed",
      }),
  })
  .strict()
  .openapi("InstanceTenantDeletion");

const ClosureInput = z
  .object({
    from: z
      .string()
      .datetime({ offset: true })
      .optional()
      .openapi({
        description:
          "When it closes, such as the end of the time it has paid for; until then everything works. Left out: " +
          "now, or when it closed if it is closed already",
      }),
    reason: z.enum(CLOSED_REASONS),
    recordsKeptUntil: z
      .string()
      .datetime({ offset: true })
      .nullable()
      .optional()
      .openapi({
        description:
          "What the company is told of how long its records are kept, after from. Nothing is deleted " +
          "by itself when it comes",
      }),
  })
  .strict()
  .openapi("InstanceTenantClosure");

const Tenant = z
  .object({
    id: z.string().uuid(),
    slug: z.string(),
    name: z.string(),
    status: z.enum(["active", "closed", "suspended", "deleting", "deleted"]).openapi({
      description:
        "active: served in full. closed: its people may only sign in and export its records, since closing.from. " +
        "suspended: nothing works, whether or not it is closed too. deleting: being deleted, or " +
        "stopped half way: run the command on the host again. deleted: gone for good; only this entry stays, " +
        "so that the slug is never used again",
    }),
    closing: Closing.nullable().openapi({
      description:
        "When it closes or closed; from is still to come while the company's paid time runs. null: open",
    }),
    baseUrl: z.string().nullable().openapi({ description: "null: the server's PUBLIC_BASE_URL" }),
    demo: z.boolean().openapi({
      description: "A made-up company for showing the apps, never a customer. Made on the server's host only",
    }),
    createdAt: z.string().datetime(),
  })
  .openapi("InstanceTenant");

const TenantCreate = z
  .object({
    slug: z.string().regex(TENANT_SLUG_RE).openapi({
      description:
        "1 to 63 lowercase letters, digits and hyphens, not starting or ending with one. Never changes",
    }),
    name: singleLine(TENANT_NAME_MAX),
    baseUrl: z.string().max(2000).nullable().optional().openapi({
      description:
        "An https URL with no credentials, query or fragment, on a host name no other tenant uses. Never changes",
    }),
    features: FeaturesIn.optional().openapi({
      description:
        'Features to switch off from the start, such as {"ifta": false}; the rest are on. Its administrators ' +
        "change them later (settings.features.update)",
    }),
  })
  .strict()
  .openapi("InstanceTenantCreate");

const OwnerInvitation = z
  .object({
    username: z
      .string()
      .regex(/^[a-z0-9._-]{3,64}$/, "3 to 64 characters from a-z 0-9 . _ -")
      .refine((v) => !UUID_RE.test(v), "must not have the form of a user id"),
    displayName: singleLine(200)
      .refine((v) => !UNSAFE_NAME.test(v), "must be printable, with no bidirectional controls")
      .optional(),
    email: z.string().max(254).email().optional(),
    ttlSeconds: z
      .number()
      .int()
      .min(5 * 60)
      .max(72 * 60 * 60)
      .default(24 * 60 * 60)
      .openapi({ description: "How long the link works" }),
  })
  .strict()
  .openapi("InstanceOwnerInvitation");

const OwnerInvited = z
  .object({
    userId: z.string(),
    username: z.string(),
    created: z.boolean().openapi({
      description: "false: the account was made by an earlier invitation, and only its link is new",
    }),
    url: z.string().openapi({ description: "The one-time link, at the company's own address. A secret" }),
    purpose: z.enum(["password-reset", "passkey-enrol"]).openapi({
      description: "What the link asks for: a password, or a passkey where password sign-in is off",
    }),
    expiresAt: z.string().datetime(),
  })
  .openapi("InstanceOwnerInvited");

// The company reads both, so there must be something to read. The history masks
// addresses, and a masked name would say nobody looked.
const seen = (max: number) =>
  singleLine(max)
    .refine((v) => !UNSAFE_NAME.test(v), "must be printable, with no bidirectional controls")
    .refine((v) => /[\p{L}\p{N}]/u.test(v), "must have a letter or a digit");
const LookInput = z
  .object({
    reason: seen(300).openapi({ description: "Why. The company's administrators read it" }),
    by: seen(100)
      .refine((v) => !v.includes("@"), "must be a name, not an email address")
      .openapi({ description: "The name of whoever is looking, not an email address" }),
  })
  .strict()
  .openapi("InstanceSupportLook");
const when = z.string().datetime().nullable();
const SupportView = z
  .object({
    people: z.object({
      accounts: z.number().int().openapi({ description: "Active accounts, drivers' own included" }),
      lastSeenAt: when.openapi({ description: "When any of them last used it" }),
      drivers: z.number().int(),
    }),
    equipment: z.object({ trucks: z.number().int(), trailers: z.number().int() }),
    use: z.object({ tripsLast30Days: z.number().int(), documentBytes: z.number().int() }),
    email: z.object({
      sender: z.enum(["server", "company"]).openapi({ description: "company: through its own mail server" }),
      lastSentAt: when,
      waiting: z.number().int().openapi({ description: "Failed at least once and to be tried again" }),
      failedLast7Days: z.number().int(),
      problem: z
        .enum(EMAIL_PROBLEMS)
        .nullable()
        .openapi({
          description:
            "Since the last message that was sent. sign-in: the mail server refuses the password. unreachable: no " +
            "answer from it. refused: it answered no, perhaps to one recipient. settings: the company's mail server " +
            "can't be used as entered. attachment: a document couldn't be attached. off: this server sends no email. " +
            "other: something else, see the server's log. null: none",
        }),
    }),
    tablets: z.object({
      paired: z.number().int(),
      quiet: z.number().int().openapi({ description: "Not heard from for a day" }),
      quietest: z.array(z.object({ unitNumber: z.string(), lastSeenAt: when })),
    }),
    jobsFailed: z.number().int().openapi({ description: "Background jobs given up on" }),
    webhooks: z
      .object({
        active: z.number().int(),
        failing: z.number().int(),
        givenUp: z.number().int().openapi({ description: "Switched off by the server after failing" }),
      })
      .openapi({ description: "People's own webhooks, not those of customers' tracking pages" }),
    programs: z
      .array(
        z.object({
          kind: z.enum(["interactive", "service", "dynamic", "metadata"]),
          site: z.string().nullable(),
          lastUsedAt: z.string().datetime(),
        }),
      )
      .openapi({
        description:
          "Programs that have been used, the last used first, at most 20. Their names are free text, so not given: " +
          "site is the host a program is known by, if it has one. Always empty with an outside identity provider",
      }),
    modules: z.array(
      z.object({ name: z.string(), connection: z.enum(["not_connected", "connected", "error"]) }),
    ),
    features: z.object({ on: z.array(z.string()), off: z.array(z.string()) }),
    settings: z
      .array(z.object({ name: z.string(), summary: z.string(), own: z.string(), server: z.string() }))
      .openapi({ description: "The fleet settings the company set itself" }),
    brand: z.object({ colors: z.boolean(), logo: z.boolean() }),
    v2Import: z
      .object({ status: z.enum(["queued", "running", "succeeded", "failed"]), at: z.string().datetime() })
      .nullable(),
  })
  .openapi("InstanceSupportView");
const SupportLooks = z
  .object({
    items: z.array(z.object({ at: z.string().datetime(), by: z.string(), reason: z.string() })),
  })
  .openapi("SupportLooks");

const PERIOD_MAX_DAYS = 400;
const Period = z
  .object({
    from: z.string().datetime({ offset: true }).openapi({ description: "The period's start" }),
    to: z
      .string()
      .datetime({ offset: true })
      .openapi({
        description: `The period's end, itself not in it: at most ${PERIOD_MAX_DAYS} days after from`,
      }),
  })
  .strict();
const TruckActivity = z
  .object({
    from: z.string().datetime(),
    to: z.string().datetime(),
    trucks: z.number().int().openapi({ description: "Trucks that ran, each counted once" }),
  })
  .openapi("InstanceTruckActivity");

const scoped = (...scopes: [Scope, ...Scope[]]) => ({ kind: "scoped", scopes }) as const;
// Adding a tenant and inviting its first owner: a sign-up service needs these
// two and must not be able to lock a company out. A 403 names the first scope,
// so the narrow one leads.
const PROVISION = [SCOPE.instanceProvision, SCOPE.instanceWrite] as const;
const json = (schema: z.ZodTypeAny, description: string) => ({
  description,
  content: { "application/json": { schema } },
});
const body = (schema: z.ZodTypeAny) => ({
  body: { content: { "application/json": { schema } }, required: true },
});
const slugParam = z.object({ slug: z.string() });

const getFleet = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/settings/fleet",
    tags: ["settings"],
    operationId: "settings.fleet.get",
    summary: "The company's fleet settings: its own value, the server's, and the one in use",
    middleware: [requireScope(SCOPE.systemAdmin)],
    responses: { 200: json(FleetSettings, "Every setting") },
  }),
  scoped(SCOPE.systemAdmin),
);
const patchFleet = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/settings/fleet",
    tags: ["settings"],
    operationId: "settings.fleet.update",
    summary: "Change the company's fleet settings",
    description:
      "Changes the settings named, all or none; null goes back to the server's value. Every server process " +
      "uses a change within ten seconds. Audited.",
    middleware: [requireScope(SCOPE.systemAdmin)],
    request: body(FleetSettingsPatch),
    responses: {
      200: json(FleetSettings, "Every setting, after the change"),
      400: problemResponse("An unknown setting, or a value that is not allowed (validation)"),
    },
  }),
  scoped(SCOPE.systemAdmin),
);

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/instance/tenants",
    tags: ["instance"],
    operationId: "instance.tenants.list",
    summary: "The tenants this server serves",
    description: "For the server's operator, at the default tenant's address only.",
    middleware: [requireScope(SCOPE.instanceRead)],
    request: { query: listParamsSchema },
    responses: {
      200: json(z.object({ items: z.array(Tenant), nextCursor: z.string().nullable() }), "In id order"),
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  scoped(SCOPE.instanceRead),
);
const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/instance/tenants/{slug}",
    tags: ["instance"],
    operationId: "instance.tenants.get",
    summary: "One tenant",
    middleware: [requireScope(SCOPE.instanceRead)],
    request: { params: slugParam },
    responses: { 200: json(Tenant, "The tenant"), 404: problemResponse("No such tenant") },
  }),
  scoped(SCOPE.instanceRead),
);
const truckActivityRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/instance/tenants/{slug}/truck-activity",
    tags: ["instance"],
    operationId: "instance.tenants.truckActivity",
    summary: "How many of a tenant's trucks ran in a period",
    description:
      "The number of trucks that arrived at or departed from a stop of a trip at a time in the period, for an " +
      "operator who charges by the truck. Cancelled trips do not count. Only the number: never which trucks. " +
      "A trip's stops count for the truck the trip has now. Counted when asked, so a stop's time entered or " +
      "corrected later, or another truck given to the trip, changes it. Works for a suspended tenant.",
    middleware: [requireScope(SCOPE.instanceRead)],
    request: { params: slugParam, query: Period },
    responses: {
      200: json(TruckActivity, "The count"),
      400: problemResponse("A bad period (validation)"),
      404: problemResponse("No such tenant"),
    },
  }),
  scoped(SCOPE.instanceRead),
);
const supportLookRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/instance/tenants/{slug}/support-look",
    tags: ["instance"],
    operationId: "instance.tenants.supportLook",
    summary: "See how a tenant is set up, to help it",
    description:
      "Settings, counts, times and what isn't working, read now. Never its loads, pay, documents, customers or " +
      "people's names; the only text the company wrote is the unit numbers of trucks whose tablet is quiet. A POST because each call is recorded, with who and why, in the tenant's own history " +
      "(settings.supportAccess.list). The operator's history says only that there was a look. Works for a closed or suspended tenant.",
    middleware: [requireScope(SCOPE.instanceSupport)],
    request: { params: slugParam, ...body(LookInput) },
    responses: {
      200: json(SupportView, "How it is set up"),
      400: problemResponse("No reason or no name (validation)"),
      404: problemResponse("No such tenant"),
      409: problemResponse("The tenant was deleted (tenant-deleted) or is the default one (default-tenant)"),
    },
  }),
  scoped(SCOPE.instanceSupport),
);
const supportAccessRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/settings/support-access",
    tags: ["settings"],
    operationId: "settings.supportAccess.list",
    summary: "When the server's operator looked at how the company is set up, and why",
    description:
      "The latest 100, newest first; the export has them all. They see settings and usage, never loads, pay or documents.",
    middleware: [requireScope(SCOPE.systemAdmin)],
    responses: { 200: json(SupportLooks, "The latest looks") },
  }),
  scoped(SCOPE.systemAdmin),
);
const createTenantRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/instance/tenants",
    tags: ["instance"],
    operationId: "instance.tenants.create",
    summary: "Add a tenant",
    description:
      "An empty fleet with no users: its first owner is made with instance.tenants.inviteOwner, or on " +
      "the server's host with olliefms --tenant <slug> create-owner. Served over HTTP only when a module maps an address to it. A repeat with the same " +
      "slug is 409. Audited.",
    middleware: [requireScope(...PROVISION)],
    request: body(TenantCreate),
    responses: {
      201: json(Tenant, "Added"),
      400: problemResponse("A bad slug, name or base URL (validation)"),
      409: problemResponse(
        "A tenant has that slug (tenant-exists), the server or a tenant uses that host name (base-url-taken), or a " +
          "feature would be on without one it needs (feature-needed)",
      ),
    },
  }),
  scoped(...PROVISION),
);
const inviteOwnerRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/instance/tenants/{slug}/owner-invitation",
    tags: ["instance"],
    operationId: "instance.tenants.inviteOwner",
    summary: "Make a tenant's first owner, with a one-time link to set the account up",
    description:
      "Makes the account with no password and answers a link for its person, for the caller to send. Until " +
      "the person has set a password or a passkey, the same username may be invited again: the new link ends " +
      "the one before, and a displayName or email given replaces the account's. After that, even if " +
      "the credential is removed later, or with another username, it is 409 owner-exists: it never opens an account a company already uses. Built-in accounts " +
      "only. The response is a secret: Idempotency-Key is refused (400). Audited.",
    middleware: [
      requireScope(...PROVISION),
      refuseIdempotencyKey("This response holds a one-time link, which is never stored for replay"),
    ],
    request: { params: slugParam, ...body(OwnerInvitation) },
    responses: {
      201: json(OwnerInvited, "Invited"),
      400: problemResponse("A bad body, or an Idempotency-Key (validation)"),
      404: problemResponse("No such tenant"),
      409: problemResponse(
        "The tenant has an owner (owner-exists), is the default one (default-tenant), suspended " +
          "(tenant-suspended), closed (tenant-closed), a demo (demo-tenant) or has no base URL (no-base-url), the username or address is another user's " +
          "(username-taken, email-taken), the address is a reserved one (reserved-email), the " +
          "invited account was disabled (account-inactive), or the server trusts an outside identity " +
          "provider (external-accounts)",
      ),
    },
  }),
  scoped(...PROVISION),
);
const suspension = (method: "put" | "delete") =>
  classifyRoute(
    createRoute({
      method,
      path: "/v1/instance/tenants/{slug}/suspension",
      tags: ["instance"],
      operationId: method === "put" ? "instance.tenants.suspend" : "instance.tenants.resume",
      summary: method === "put" ? "Suspend a tenant" : "Resume a suspended tenant",
      description:
        method === "put"
          ? "Its requests answer 403 tenant-suspended within ten seconds and its jobs wait. Nothing is " +
            "deleted. Suspending a suspended tenant changes nothing. Audited."
          : "Its requests and jobs run again. Resuming an active tenant changes nothing. Audited.",
      middleware: [requireScope(SCOPE.instanceWrite)],
      request: { params: slugParam },
      responses: {
        200: json(Tenant, "The tenant, after the change"),
        404: problemResponse("No such tenant"),
        ...(method === "put"
          ? { 409: problemResponse("The default tenant cannot be suspended (default-tenant)") }
          : {}),
      },
    }),
    scoped(SCOPE.instanceWrite),
  );

const closure = <M extends "put" | "delete">(method: M) =>
  createRoute({
    method,
    path: "/v1/instance/tenants/{slug}/closure",
    tags: ["instance"],
    operationId: method === "put" ? "instance.tenants.close" : "instance.tenants.reopen",
    summary: method === "put" ? "Close a tenant, now or at a time to come" : "Open a closed tenant again",
    description:
      method === "put"
        ? "For a company that left, paused or has not paid. From then its people can only sign in and export " +
          "its records; every other request is 403 company-closed, within ten seconds. Nothing is deleted. A " +
          "repeat replaces what was set. To lock everyone out instead, suspend it. Audited."
        : "Everything works again within ten seconds, and a closing to come is called off. A tenant that is " +
          "suspended stays suspended. Opening an open tenant changes nothing. Audited.",
    middleware: [requireScope(SCOPE.instanceWrite)],
    request: { params: slugParam, ...(method === "put" ? body(ClosureInput) : {}) },
    responses: {
      200: json(Tenant, "The tenant, after the change"),
      404: problemResponse("No such tenant"),
      ...(method === "put"
        ? {
            400: problemResponse("A bad time or reason (validation)"),
            409: problemResponse(
              "The default tenant cannot be closed (default-tenant), or the records would be kept until before " +
                "it closes (kept-until-too-early)",
            ),
          }
        : {}),
    },
  });
const closeRoute = classifyRoute(closure("put"), scoped(SCOPE.instanceWrite));
const reopenRoute = classifyRoute(closure("delete"), scoped(SCOPE.instanceWrite));

const deletion = <M extends "put" | "delete">(method: M) =>
  createRoute({
    method,
    path: "/v1/instance/tenants/{slug}/deletion",
    tags: ["instance"],
    operationId: method === "put" ? "instance.tenants.scheduleDeletion" : "instance.tenants.cancelDeletion",
    summary: method === "put" ? "Say from when a closed tenant may be deleted" : "Call a deletion off",
    description:
      method === "put"
        ? "Deletes nothing, then or later: it warns the tenant's owners by email, two weeks and three days " +
          "before, and deleting is a command on the server's host (olliefms tenant delete) that refuses until " +
          "this time has come. Opening the tenant again, or closing it on other terms, calls it off. Audited."
        : "The tenant stays closed and its records stay. Calling off nothing changes nothing. Audited.",
    middleware: [requireScope(SCOPE.instanceWrite)],
    request: { params: slugParam, ...(method === "put" ? body(DeletionInput) : {}) },
    responses: {
      200: json(Tenant, "The tenant, after the change"),
      404: problemResponse("No such tenant"),
      409: problemResponse(
        method === "put"
          ? "The tenant is not closed (tenant-open), is the default one (default-tenant) or was deleted " +
              "(tenant-deleted), the time is too early (too-early), or nothing says how long its records are " +
              "kept (no-kept-until)"
          : "The tenant was deleted (tenant-deleted)",
      ),
      ...(method === "put" ? { 400: problemResponse("A bad time or reason (validation)") } : {}),
    },
  });
const scheduleDeletionRoute = classifyRoute(deletion("put"), scoped(SCOPE.instanceWrite));
const cancelDeletionRoute = classifyRoute(deletion("delete"), scoped(SCOPE.instanceWrite));

const caller = administrator;
// The one of the two scopes the caller came with, which adminWrite judges again.
const provisionScope = (c: Context<PrincipalEnv>): Scope =>
  covers(caller(c).scopes, SCOPE.instanceWrite) ? SCOPE.instanceWrite : SCOPE.instanceProvision;
const badInput = (detail: string) => new Problem(400, "validation", "Validation Failed", detail);

const present = (t: TenantRow) => ({
  id: t.id,
  slug: t.slug,
  name: t.name,
  status: shownState(t),
  closing: closingOf(t),
  baseUrl: t.baseUrl,
  demo: t.demo,
  createdAt: t.createdAt.toISOString(),
});

const presentFleet = (rows: Awaited<ReturnType<typeof describeTunables>>) => ({
  settings: rows.map((r) => ({
    name: r.name,
    summary: r.summary,
    own: r.value,
    server: r.instance,
    effective: r.value ?? r.instance,
  })),
});

export function mountTenancyRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const adminWrite = adminWriter(deps);

  app.openapi(getFleet, async (c) => {
    caller(c);
    return c.json(presentFleet(await describeTunables(deps.db)), 200);
  });

  app.openapi(patchFleet, async (c) => {
    const input = c.req.valid("json") as Partial<Record<TunableName, string | null>>;
    // In catalog order, so two changes at once lock the rows in the same order.
    const changes = TUNABLE_NAMES.flatMap((name) => {
      const raw = input[name];
      if (raw === undefined) return [];
      if (raw === null) return [{ name, stored: null as string | null }];
      const parsed = parseTunable(name, raw);
      if (typeof parsed === "string") throw badInput(`${name}: ${parsed}`);
      return [{ name, stored: parsed.stored as string | null }];
    });
    const entries = changes.map(
      ({ name, stored }): AuditEntry =>
        stored === null
          ? { command: "tenant settings unset", draft: { target: name, detail: { setting: name } } }
          : {
              command: "tenant settings set",
              draft: { target: name, detail: { setting: name, value: stored } },
            },
    );
    const rows = await adminWrite(c, SCOPE.systemAdmin, entries, async (tx) => {
      for (const { name, stored } of changes) {
        if (stored === null) await clearTunable(tx, name);
        else await storeTunable(tx, name, stored);
      }
      return describeTunables(tx);
    });
    // Again now that it is committed: a read in between kept the old values.
    forgetTunables();
    return c.json(presentFleet(rows), 200);
  });

  app.openapi(listRoute, async (c) => {
    caller(c);
    const { limit, cursor } = c.req.valid("query");
    const rows = await pageTenants(deps.db, {
      limit,
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map(present), nextCursor }, 200);
  });

  app.openapi(getRoute, async (c) => {
    caller(c);
    const { slug } = c.req.valid("param");
    const row = TENANT_SLUG_RE.test(slug) ? await findTenantBySlug(deps.db, slug) : undefined;
    if (!row) throw notFound("Tenant not found");
    return c.json(present(row), 200);
  });

  app.openapi(truckActivityRoute, async (c) => {
    caller(c);
    const { slug } = c.req.valid("param");
    const query = c.req.valid("query");
    const from = new Date(query.from);
    const to = new Date(query.to);
    if (!(from < to)) throw badInput("to: must be after from");
    // Years the database can't hold would be a server error.
    if (from.getUTCFullYear() < 2000 || to.getUTCFullYear() > 2100)
      throw badInput("from, to: must be in the years 2000 to 2100");
    if (to.getTime() - from.getTime() > PERIOD_MAX_DAYS * 86_400_000)
      throw badInput(`to: must be at most ${PERIOD_MAX_DAYS} days after from`);
    const row = TENANT_SLUG_RE.test(slug) ? await findTenantBySlug(deps.db, slug) : undefined;
    if (!row) throw notFound("Tenant not found");
    const trucks = await deps.db.transaction((tx) =>
      inTenantOf(tx, row.id, () => trucksThatRan(tx, from, to)),
    );
    return c.json({ from: from.toISOString(), to: to.toISOString(), trucks }, 200);
  });

  app.openapi(supportAccessRoute, async (c) => {
    caller(c);
    return c.json({ items: await supportLooks(deps.db) }, 200);
  });

  app.openapi(supportLookRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const { by, reason } = c.req.valid("json") as z.infer<typeof LookInput>;
    if (!TENANT_SLUG_RE.test(slug)) throw notFound("Tenant not found");
    const actor = apiActor(caller(c));
    const command = "tenant support look";
    // Who and why go only into the company's history, which ends with the company.
    const draft: AuditDraft = { target: slug, detail: { slug } };
    const view = await adminWrite(c, SCOPE.instanceSupport, [{ command, draft }], async (tx) => {
      const row = await findTenantBySlug(tx, slug);
      if (!row) throw notFound("Tenant not found");
      if (["deleting", "deleted"].includes(shownState(row)))
        throw refused("tenant-deleted", "the tenant was deleted");
      // Its history has no end, so nobody's name and reason go there.
      if (row.id === DEFAULT_TENANT_ID)
        throw refused("default-tenant", "the default tenant is the operator's own");
      draft.detail.tenantId = row.id;
      return inTenantOf(tx, row.id, async () => {
        await recordAudit(tx, command, { target: null, detail: { by, reason } }, { result: "ok" }, actor);
        return supportView(tx, deps.builtin?.connectedPrograms);
      });
    });
    return c.json(view, 200, { "cache-control": "no-store" });
  });

  app.openapi(createTenantRoute, async (c) => {
    const input = c.req.valid("json") as z.infer<typeof TenantCreate>;
    const baseUrl = input.baseUrl == null ? null : parseBaseUrl(input.baseUrl);
    if (input.baseUrl != null && baseUrl === null)
      throw badInput("baseUrl: must be an https URL with no credentials, query or fragment");
    const { slug, name } = input;
    const features = (input.features ?? {}) as FeaturesPatch;
    const featuresOff = FEATURE_NAMES.filter((f) => features[f] === false);
    const draft: AuditDraft = {
      target: slug,
      detail: { slug, name, baseUrl, ...(featuresOff.length ? { featuresOff } : {}) },
    };
    const row = await adminWrite(c, provisionScope(c), [{ command: "tenant create", draft }], async (tx) => {
      const made = await addTenant(tx, deps.config, { slug, name, baseUrl });
      draft.detail.tenantId = made.id;
      if (input.features) await inTenantOf(tx, made.id, () => setFeatures(tx, features));
      return made;
    });
    return c.json(present(row), 201);
  });

  app.openapi(inviteOwnerRoute, async (c) => {
    const { slug } = c.req.valid("param");
    const input = c.req.valid("json") as z.infer<typeof OwnerInvitation>;
    if (!TENANT_SLUG_RE.test(slug)) throw notFound("Tenant not found");
    const { builtin } = deps;
    const { username } = input;
    const draft: AuditDraft = { target: slug, detail: { slug, username } };
    const invited = await adminWrite(
      c,
      provisionScope(c),
      [{ command: "tenant owner invite", draft }],
      async (tx) => {
        if (!builtin)
          throw refused("external-accounts", "accounts are managed at this server's identity provider");
        const tenant = await invitableTenant(tx, slug);
        draft.detail.tenantId = tenant.id;
        // The link names the company's own address, which this process may not have met.
        noteTenant(tenant);
        const made = await inTenantOf(tx, tenant.id, () =>
          builtin.inviteOwner(tx, {
            username,
            ttlSeconds: input.ttlSeconds,
            ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
            ...(input.email !== undefined ? { email: input.email } : {}),
          }),
        );
        Object.assign(draft.detail, {
          userId: made.userId,
          created: made.created,
          purpose: made.link.purpose,
          linkId: made.link.linkId,
          expiresAt: made.link.expiresAt.toISOString(),
        });
        return made;
      },
    );
    const { url, purpose, expiresAt } = invited.link;
    return c.json(
      {
        userId: invited.userId,
        username,
        created: invited.created,
        url,
        purpose: purpose as "password-reset" | "passkey-enrol",
        expiresAt: expiresAt.toISOString(),
      },
      201,
      { "cache-control": "no-store" },
    );
  });

  for (const [method, to, command] of [
    ["put", "suspended", "tenant suspend"],
    ["delete", "active", "tenant resume"],
  ] as const) {
    app.openapi(suspension(method), async (c) => {
      const { slug } = c.req.valid("param") as { slug: string };
      if (!TENANT_SLUG_RE.test(slug)) throw notFound("Tenant not found");
      const draft: AuditDraft = { target: slug, detail: { slug } };
      const row = await adminWrite(c, SCOPE.instanceWrite, [{ command, draft }], async (tx) => {
        const { before, after } = await changeTenantStatus(tx, slug, to);
        Object.assign(draft.detail, { tenantId: before.id, previousStatus: before.status });
        return after;
      });
      return c.json(present(row), 200);
    });
  }

  app.openapi(closeRoute, async (c) => {
    const { slug } = c.req.valid("param") as { slug: string };
    const input = c.req.valid("json" as never) as z.infer<typeof ClosureInput>;
    if (!TENANT_SLUG_RE.test(slug)) throw notFound("Tenant not found");
    const date = (value: string | null | undefined) => (value == null ? null : new Date(value));
    const draft: AuditDraft = { target: slug, detail: { slug } };
    const row = await adminWrite(c, SCOPE.instanceWrite, [{ command: "tenant close", draft }], async (tx) => {
      const { before, after } = await closeTenant(tx, slug, {
        from: date(input.from),
        reason: input.reason,
        recordsKeptUntil: date(input.recordsKeptUntil),
      });
      Object.assign(draft.detail, closureAudit(before, after));
      return after;
    });
    return c.json(present(row), 200);
  });

  app.openapi(reopenRoute, async (c) => {
    const { slug } = c.req.valid("param") as { slug: string };
    if (!TENANT_SLUG_RE.test(slug)) throw notFound("Tenant not found");
    const draft: AuditDraft = { target: slug, detail: { slug } };
    const row = await adminWrite(
      c,
      SCOPE.instanceWrite,
      [{ command: "tenant reopen", draft }],
      async (tx) => {
        const { before, after } = await reopenTenant(tx, slug);
        Object.assign(draft.detail, closureAudit(before, after));
        return after;
      },
    );
    return c.json(present(row), 200);
  });

  app.openapi(scheduleDeletionRoute, async (c) => {
    const { slug } = c.req.valid("param") as { slug: string };
    const input = c.req.valid("json" as never) as z.infer<typeof DeletionInput>;
    if (!TENANT_SLUG_RE.test(slug)) throw notFound("Tenant not found");
    const draft: AuditDraft = { target: slug, detail: { slug } };
    const row = await adminWrite(
      c,
      SCOPE.instanceWrite,
      [{ command: "tenant deletion schedule", draft }],
      async (tx) => {
        const { before, after } = await scheduleDeletion(tx, slug, {
          reason: input.reason,
          after: input.after === undefined ? null : new Date(input.after),
        });
        Object.assign(draft.detail, deletionAudit(before, after));
        return after;
      },
    );
    return c.json(present(row), 200);
  });

  app.openapi(cancelDeletionRoute, async (c) => {
    const { slug } = c.req.valid("param") as { slug: string };
    if (!TENANT_SLUG_RE.test(slug)) throw notFound("Tenant not found");
    const draft: AuditDraft = { target: slug, detail: { slug } };
    const row = await adminWrite(
      c,
      SCOPE.instanceWrite,
      [{ command: "tenant deletion cancel", draft }],
      async (tx) => {
        const { before, after } = await cancelDeletion(tx, slug);
        Object.assign(draft.detail, deletionAudit(before, after));
        return after;
      },
    );
    return c.json(present(row), 200);
  });
}
