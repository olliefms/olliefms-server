import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type AuditDraft, type AuditedCommand, apiActor, recordAudit, recordRefusal } from "../cli/audit.js";
import { assertStillHolds, currentAuthority } from "../core/auth/authority.js";
import { toWire } from "../core/auth/prefix.js";
import {
  clientIdOf,
  type PrincipalEnv,
  requireScope,
  type SignedIn,
  signInRequired,
} from "../core/auth/principal.js";
import { covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { problemResponse } from "../http/fields.js";
import { type IdempotentResult, refuseIdempotencyKey, replayOrRun } from "../http/idempotency.js";
import { payloadTooLargeResponse } from "../http/problemResponses.js";
import { insufficientScope, notFound, Problem, principalDisabled } from "../http/problems.js";
import { classifyRoute, declareRoute } from "../policy/credentials.js";
import { type ModuleHost, modulesHere } from "./host.js";
import type { LoadedModule } from "./manifest.js";
import {
  disableModule,
  dropConnect,
  enableModule,
  ModuleOpError,
  putSettings,
  saveConnect,
  startConnect,
  takeConnectState,
} from "./ops.js";
import { jsonSchemaOf } from "./settings.js";
import { findState, type ModuleStateRow, statesOf } from "./state.js";

// The generic module routes (docs/adr/0002-modules-and-tenancy.md, section 4):
// every module is listed, enabled, configured and connected the same way from
// any client. Modules add no routes of their own. All but the connect callback
// need system:admin; writes judge the caller's authority now and write an
// admin_audit row (os_user "(api)"), never an event.

const Connection = z
  .object({
    status: z.enum(["not_connected", "connected", "error"]),
    account: z.string().nullable().openapi({ description: "The connected account, as the module names it" }),
    error: z
      .string()
      .nullable()
      .openapi({ description: "Why the connection stopped working (status error)" }),
    connectedAt: z.string().datetime().nullable(),
  })
  .openapi("ModuleConnection");

const Module = z
  .object({
    name: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    publisher: z.string(),
    version: z.string(),
    license: z.string().openapi({ description: "SPDX licence expression" }),
    coreApi: z.string().openapi({ description: "The module API versions it supports" }),
    enabled: z.boolean(),
    events: z
      .object({
        types: z.array(z.string()),
        cursor: z.string().nullable().openapi({ description: "The last journal event id handled" }),
        error: z
          .string()
          .nullable()
          .openapi({ description: "Why delivery stopped; enabling the module again resumes it" }),
      })
      .nullable()
      .openapi({ description: "The events it subscribes to, or null" }),
    jobs: z.array(z.string()).openapi({ description: "Its job kinds" }),
    scopes: z
      .array(
        z.object({
          name: z.string().openapi({ description: "As a token carries it, with the server's scope prefix" }),
          description: z.string(),
          defaultRoles: z.array(z.string()).openapi({
            description:
              "Built-in roles that hold it besides owner, as the module declares them (built-in accounts only)",
          }),
        }),
      )
      .openapi({ description: "The scopes it adds to the catalog" }),
    eventKinds: z.array(z.string()).openapi({ description: "The kinds of record it writes events about" }),
    notificationTypes: z.array(z.string()).openapi({ description: "The notification types it raises" }),
    hasSettings: z.boolean(),
    connection: Connection.nullable().openapi({ description: "Null when the module has no connect flow" }),
    updatedAt: z.string().datetime(),
  })
  .openapi("Module");

const Settings = z
  .object({
    schema: z.record(z.string(), z.unknown()).openapi({ description: "JSON Schema of the settings" }),
    values: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .openapi({ description: "Every setting that is not secret, defaults filled in" }),
    secrets: z.record(z.string(), z.boolean()).openapi({
      description: "Each secret setting, and whether it holds a value. Secrets are never returned.",
    }),
  })
  .openapi("ModuleSettings");

const SettingsBody = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
  .openapi("ModuleSettingsPut", {
    description:
      "The whole set. A setting left out takes its default; a secret left out keeps its value, and null clears it.",
  });

const PatchBody = z
  .object({
    enabled: z.boolean().openapi({
      description:
        "true enables it (delivery starts at the newest event); true on an enabled module whose event " +
        "delivery stopped resumes it. false disables it: no events, jobs held.",
    }),
  })
  .strict()
  .openapi("ModulePatch");

const ConnectBody = z
  .object({
    returnTo: z
      .string()
      .url()
      .optional()
      .openapi({
        description:
          "Where to send the browser when the flow ends, on this server's origin or one CORS_ORIGINS lists; " +
          "it gets module and connect=connected|error added. Left out: the callback answers JSON.",
      }),
  })
  .strict()
  .openapi("ModuleConnectStart");

const Name = z.object({ name: z.string() });
const admin = { kind: "scoped", scopes: [SCOPE.systemAdmin] } as const;
const missing = problemResponse("No such module loaded (not-found)");
const IDEMPOTENT = "Accepts Idempotency-Key.";

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/modules",
    tags: ["modules"],
    operationId: "modules.list",
    summary: "List the modules this server has loaded (OLLIE_MODULES)",
    description:
      "A module that serves the whole server, such as the one that gives each company its address, is listed " +
      "only to the server's operator, in the default tenant. To every other company it is not found.",
    middleware: [requireScope(SCOPE.systemAdmin)],
    responses: {
      200: {
        description: "Loaded modules, in OLLIE_MODULES order",
        content: { "application/json": { schema: z.object({ items: z.array(Module) }) } },
      },
    },
  }),
  admin,
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/modules/{name}",
    tags: ["modules"],
    operationId: "modules.get",
    summary: "Read one module",
    middleware: [requireScope(SCOPE.systemAdmin)],
    request: { params: Name },
    responses: {
      200: { description: "The module", content: { "application/json": { schema: Module } } },
      404: missing,
    },
  }),
  admin,
);

const patchRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/modules/{name}",
    tags: ["modules"],
    operationId: "modules.update",
    summary: "Enable or disable a module",
    description: IDEMPOTENT,
    middleware: [requireScope(SCOPE.systemAdmin)],
    request: {
      params: Name,
      body: { content: { "application/json": { schema: PatchBody } }, required: true },
    },
    responses: {
      200: { description: "The module as it is now", content: { "application/json": { schema: Module } } },
      400: problemResponse("An invalid field (validation)"),
      404: missing,
      409: problemResponse("idempotency-in-progress"),
      413: payloadTooLargeResponse("1 MiB"),
      422: problemResponse("The Idempotency-Key was used for another request (idempotency-mismatch)"),
    },
  }),
  admin,
);

const getSettingsRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/modules/{name}/settings",
    tags: ["modules"],
    operationId: "modules.settings.get",
    summary: "A module's settings schema and values (never its secrets)",
    middleware: [requireScope(SCOPE.systemAdmin)],
    request: { params: Name },
    responses: {
      200: { description: "Schema and values", content: { "application/json": { schema: Settings } } },
      404: missing,
    },
  }),
  admin,
);

const putSettingsRoute = classifyRoute(
  createRoute({
    method: "put",
    path: "/v1/modules/{name}/settings",
    tags: ["modules"],
    operationId: "modules.settings.put",
    summary: "Replace a module's settings",
    description: `Checked against the module's schema as a whole. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.systemAdmin)],
    request: {
      params: Name,
      body: { content: { "application/json": { schema: SettingsBody } }, required: true },
    },
    responses: {
      200: { description: "Schema and values now", content: { "application/json": { schema: Settings } } },
      400: problemResponse("A setting is unknown, missing or invalid (validation, with errors)"),
      404: missing,
      409: problemResponse("idempotency-in-progress"),
      413: payloadTooLargeResponse("1 MiB"),
      422: problemResponse("The Idempotency-Key was used for another request (idempotency-mismatch)"),
    },
  }),
  admin,
);

const NO_KEY = "Idempotency-Key is not accepted: the answer carries a single-use link";

const connectRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/modules/{name}/connect",
    tags: ["modules"],
    operationId: "modules.connect",
    summary: "Start connecting a module to its outside system",
    description:
      "Answers the outside system's authorize URL, for the administrator's browser. It carries a single-use " +
      "state that expires in 10 minutes; the outside system returns the browser to " +
      "/v1/modules/{name}/connect/callback. Refuses Idempotency-Key.",
    middleware: [requireScope(SCOPE.systemAdmin), refuseIdempotencyKey(NO_KEY)],
    request: {
      params: Name,
      body: { content: { "application/json": { schema: ConnectBody } }, required: false },
    },
    responses: {
      200: {
        description: "Where to send the browser",
        content: {
          "application/json": {
            schema: z
              .object({ url: z.string(), expiresAt: z.string().datetime() })
              .openapi("ModuleConnectLink"),
          },
        },
      },
      400: problemResponse("returnTo is not an allowed origin, or Idempotency-Key was sent (validation)"),
      404: missing,
      409: problemResponse("The module has no connect flow (not-connectable)"),
      413: payloadTooLargeResponse("1 MiB"),
    },
  }),
  admin,
);

const callbackRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/modules/{name}/connect/callback",
    tags: ["modules"],
    operationId: "modules.connectCallback",
    summary: "Where the outside system returns the browser",
    description:
      "Public: the single-use state is the credential. Redirects (303) to the returnTo given at the start, or " +
      "answers JSON.",
    request: {
      params: Name,
      query: z.looseObject({
        state: z.string().optional().openapi({ description: "The single-use state the flow started with" }),
      }),
    },
    responses: {
      200: {
        description: "Connected",
        content: {
          "application/json": {
            schema: z
              .object({ module: z.string(), status: z.literal("connected"), account: z.string().nullable() })
              .openapi("ModuleConnected"),
          },
        },
      },
      303: { description: "To returnTo, with module and connect=connected or connect=error" },
      400: problemResponse("The state is missing, unknown, used or expired (invalid-state)"),
      403: problemResponse(
        "The administrator who started the flow no longer holds system:admin (insufficient_scope or principal_disabled)",
      ),
      404: missing,
      502: problemResponse("The outside system or the module refused the connection (connect-failed)"),
    },
  }),
  { kind: "public" },
);

const disconnectRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/modules/{name}/connect",
    tags: ["modules"],
    operationId: "modules.disconnect",
    summary: "Drop a module's connection",
    description:
      "The stored credentials are deleted; the module is asked to revoke them at the outside system after.",
    middleware: [requireScope(SCOPE.systemAdmin)],
    request: { params: Name },
    responses: {
      200: { description: "The module as it is now", content: { "application/json": { schema: Module } } },
      404: missing,
      409: problemResponse("The module has no connect flow (not-connectable)"),
    },
  }),
  admin,
);

type ModuleBody = z.infer<typeof Module>;

export function presentModule(m: LoadedModule, row: ModuleStateRow, prefix: string): ModuleBody {
  const d = m.def;
  return {
    name: d.name,
    title: d.title,
    description: d.description ?? null,
    publisher: d.publisher,
    version: d.version,
    license: d.license,
    coreApi: d.coreApi,
    enabled: row.enabled,
    events: d.events
      ? {
          types: [...d.events.types],
          cursor: row.eventCursor === null ? null : String(row.eventCursor),
          error: row.deliveryError,
        }
      : null,
    jobs: (d.jobs ?? []).map((j) => `${d.name}.${j.kind}`),
    scopes: Object.entries(d.scopes ?? {}).map(([name, def]) => ({
      name: toWire(name as Scope, prefix),
      description: def.description,
      defaultRoles: [...(def.defaultRoles ?? [])],
    })),
    eventKinds: Object.keys(d.eventKinds ?? {}),
    notificationTypes: Object.keys(d.notificationTypes ?? {}),
    hasSettings: Object.keys(d.settings ?? {}).length > 0,
    connection: d.connect
      ? {
          status: row.connectionStatus,
          account: row.connectionAccount,
          error: row.connectionError,
          connectedAt: row.connectedAt?.toISOString() ?? null,
        }
      : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function presentSettings(host: ModuleHost, m: LoadedModule, row: ModuleStateRow) {
  const fields = m.def.settings ?? {};
  const all = host.settingsOf(m, { ...row, secrets: {} });
  return {
    schema: jsonSchemaOf(fields),
    values: all,
    secrets: Object.fromEntries(m.secretFields.map((f) => [f, Object.hasOwn(row.secrets, f)])),
  };
}

const caller = (c: Context<PrincipalEnv>): SignedIn => {
  const p = c.get("principal");
  if (p.kind === "anonymous") throw signInRequired(c);
  return p;
};

const noSuchModule = () => notFound("No module by that name is loaded");

function asProblem(err: unknown): Problem | null {
  if (err instanceof Problem) return err;
  if (!(err instanceof ModuleOpError)) return null;
  if (err.reason === "invalid-settings") {
    return new Problem(400, "validation", "Validation Failed", err.message, { errors: err.problems });
  }
  if (err.reason === "invalid-state") return new Problem(400, "invalid-state", "Bad Request", err.message);
  return new Problem(409, err.reason, "Conflict", err.message);
}

// returnTo must be on an origin this server answers for.
function allowedReturn(deps: AppDeps, returnTo: string | undefined): string | null {
  if (returnTo === undefined) return null;
  const origin = new URL(returnTo).origin;
  const allowed = [new URL(deps.config.publicBaseUrl).origin, ...deps.config.corsOrigins];
  if (!allowed.includes(origin)) {
    throw new Problem(
      400,
      "validation",
      "Validation Failed",
      "returnTo must be on this server's origin or one CORS_ORIGINS lists",
    );
  }
  return returnTo;
}

export function mountModuleRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const host = deps.modules;
  const loaded = (name: string) => modulesHere(host).find((m) => m.def.name === name);
  const need = (name: string) => {
    const m = loaded(name);
    if (!m || !host) throw noSuchModule();
    return { m, host };
  };
  const stateOf = async (m: LoadedModule) => {
    const row = await findState(deps.db, m.def.name);
    if (!row) throw noSuchModule();
    return row;
  };
  // The tenant's state rows exist before any route reads them.
  if (host) {
    for (const path of ["/v1/modules", "/v1/modules/*"]) {
      declareRoute("ALL", path);
      app.use(path, async (_c, next) => {
        await host.ensureTenant();
        return next();
      });
    }
  }

  // One audited administrator write: authority now (system:admin still held),
  // the change, and its admin_audit row in the same transaction; a refusal is
  // recorded on its own after the rollback.
  async function adminWrite(
    c: Context<PrincipalEnv>,
    command: AuditedCommand,
    draft: AuditDraft,
    idempotent: boolean,
    change: (tx: Tx) => Promise<IdempotentResult>,
  ): Promise<IdempotentResult> {
    const p = caller(c);
    draft.detail.credentialKind = p.kind;
    const actor = apiActor(p);
    const now = async (tx: Tx) => {
      const current = await currentAuthority(tx, deps.builtin, p);
      assertStillHolds(current, SCOPE.systemAdmin, c.get("scopePrefix"));
      return current;
    };
    const run = async (tx: Tx) => {
      const result = await change(tx);
      await recordAudit(tx, command, draft, { result: "ok" }, actor);
      return result;
    };
    const isolation = { isolationLevel: "read committed" } as const;
    try {
      return idempotent
        ? await replayOrRun(
            deps.db,
            c.req.header("idempotency-key"),
            p,
            c.req.method,
            c.req.path,
            run,
            isolation,
            now,
          )
        : await deps.db.transaction(async (tx) => {
            await now(tx);
            return run(tx);
          }, isolation);
    } catch (err) {
      const problem = asProblem(err);
      if (!problem) throw err;
      if (problem.slug !== "idempotency-in-progress" && problem.slug !== "idempotency-mismatch") {
        await recordRefusal(deps.db, command, draft, problem.slug, actor);
      }
      throw problem;
    }
  }

  app.openapi(listRoute, async (c) => {
    caller(c);
    const modules = modulesHere(host);
    const rows = await statesOf(
      deps.db,
      modules.map((m) => m.def.name),
    );
    const items = modules.flatMap((m) => {
      const row = rows.get(m.def.name);
      return row ? [presentModule(m, row, c.get("scopePrefix"))] : [];
    });
    return c.json({ items }, 200);
  });

  app.openapi(getRoute, async (c) => {
    caller(c);
    const { m } = need(c.req.valid("param").name);
    return c.json(presentModule(m, await stateOf(m), c.get("scopePrefix")), 200);
  });

  app.openapi(patchRoute, async (c) => {
    const { m, host: h } = need(c.req.valid("param").name);
    const { enabled } = c.req.valid("json");
    const draft: AuditDraft = { target: m.def.name, detail: { module: m.def.name } };
    const { status, body } = await adminWrite(
      c,
      enabled ? "module enable" : "module disable",
      draft,
      true,
      async (tx) => {
        const outcome = enabled ? await enableModule(tx, h, m) : await disableModule(tx, m);
        Object.assign(draft.detail, outcome);
        const row = await findState(tx, m.def.name);
        if (!row) throw noSuchModule();
        return { status: 200, body: presentModule(m, row, c.get("scopePrefix")) };
      },
    );
    if (enabled) deps.jobs?.wake();
    return c.json(body as ModuleBody, status as 200);
  });

  app.openapi(getSettingsRoute, async (c) => {
    caller(c);
    const { m, host: h } = need(c.req.valid("param").name);
    return c.json(presentSettings(h, m, await stateOf(m)), 200);
  });

  app.openapi(putSettingsRoute, async (c) => {
    const { m, host: h } = need(c.req.valid("param").name);
    const input = c.req.valid("json");
    const draft: AuditDraft = { target: m.def.name, detail: { module: m.def.name } };
    const { status, body } = await adminWrite(c, "module settings set", draft, true, async (tx) => {
      Object.assign(draft.detail, await putSettings(tx, h, m, input));
      const row = await findState(tx, m.def.name);
      if (!row) throw noSuchModule();
      return { status: 200, body: presentSettings(h, m, row) };
    });
    return c.json(body as z.infer<typeof Settings>, status as 200);
  });

  app.openapi(connectRoute, async (c) => {
    const p = caller(c);
    const { m, host: h } = need(c.req.valid("param").name);
    // The body is optional: without one there is no returnTo.
    const body = (c.req.valid("json") as z.infer<typeof ConnectBody> | undefined) ?? {};
    const returnTo = allowedReturn(deps, body.returnTo);
    try {
      // Authority now, as for any administrator write; nothing durable is
      // written but the single-use state.
      await deps.db.transaction(async (tx) => {
        const current = await currentAuthority(tx, deps.builtin, p);
        assertStillHolds(current, SCOPE.systemAdmin, c.get("scopePrefix"));
      });
      const link = await startConnect(deps.db, h, m, {
        principalId: p.principalId,
        clientId: clientIdOf(p),
        returnTo,
        publicBaseUrl: deps.config.publicBaseUrl,
      });
      return c.json({ url: link.url, expiresAt: link.expiresAt.toISOString() }, 200);
    } catch (err) {
      throw asProblem(err) ?? err;
    }
  });

  app.openapi(callbackRoute, async (c) => {
    const { m, host: h } = need(c.req.valid("param").name);
    const query = c.req.valid("query");
    const flow = m.def.connect;
    if (!flow) throw new Problem(409, "not-connectable", "Conflict", `${m.def.name} has no connect flow`);
    const state = query.state;
    if (!state) throw new Problem(400, "invalid-state", "Bad Request", "The state is missing");
    let pending: Awaited<ReturnType<typeof takeConnectState>>;
    try {
      pending = await takeConnectState(deps.db, m, state);
    } catch (err) {
      throw asProblem(err) ?? err;
    }
    const actor = {
      osUser: "(api)",
      actorPrincipalId: pending.principalId,
      actorClientId: pending.clientId,
    };
    const draft: AuditDraft = { target: m.def.name, detail: { module: m.def.name, credentialKind: "token" } };
    const back = (outcome: "connected" | "error") => {
      if (!pending.returnTo) return null;
      const url = new URL(pending.returnTo);
      url.searchParams.set("module", m.def.name);
      url.searchParams.set("connect", outcome);
      return url.toString();
    };
    // The administrator who started the flow must still hold system:admin now
    // (built-in mode): up to 10 minutes may have passed, and a role taken away
    // meanwhile must not connect. Judged before the module calls its outside
    // system, and again in the transaction that stores the credentials.
    const stillAdmin = async (tx: Tx) => {
      if (!deps.builtin) return;
      const entitled = await deps.builtin.entitlement(tx, pending.principalId);
      if (entitled === null) throw principalDisabled();
      if (!covers(entitled, SCOPE.systemAdmin)) {
        throw insufficientScope(SCOPE.systemAdmin, deps.config.scopePrefix);
      }
    };
    try {
      await deps.db.transaction(stillAdmin, { isolationLevel: "read committed" });
    } catch (err) {
      if (!(err instanceof Problem)) throw err;
      await recordRefusal(deps.db, "module connect", draft, err.slug, actor);
      const to = back("error");
      if (to) return c.redirect(to, 303);
      throw err;
    }
    let result: Awaited<ReturnType<typeof flow.finish>>;
    try {
      // Outside any transaction: the module calls its outside system.
      result = await flow.finish({
        redirectUri: `${deps.config.publicBaseUrl}/v1/modules/${m.def.name}/connect/callback`,
        query: Object.fromEntries(
          Object.entries(query).filter(
            (e): e is [string, string] => e[0] !== "state" && typeof e[1] === "string",
          ),
        ),
        settings: h.settingsOf(m, await stateOf(m)),
      });
    } catch (err) {
      // The module's message may echo what the outside system sent: logged by name only.
      console.warn(
        `module ${m.def.name}: connect finish failed (${err instanceof Error ? err.name : "error"})`,
      );
      await recordRefusal(deps.db, "module connect", draft, "connect-failed", actor);
      const to = back("error");
      if (to) return c.redirect(to, 303);
      throw new Problem(
        502,
        "connect-failed",
        "Bad Gateway",
        "The outside system or the module refused the connection",
      );
    }
    const saved = await deps.db.transaction(
      async (tx) => {
        await stillAdmin(tx);
        const out = await saveConnect(tx, h, m, result);
        draft.detail.account = out.account;
        await recordAudit(tx, "module connect", draft, { result: "ok" }, actor);
        return out;
      },
      { isolationLevel: "read committed" },
    );
    const to = back("connected");
    if (to) return c.redirect(to, 303);
    return c.json({ module: m.def.name, status: "connected" as const, account: saved.account }, 200);
  });

  app.openapi(disconnectRoute, async (c) => {
    const { m, host: h } = need(c.req.valid("param").name);
    const flow = m.def.connect;
    if (!flow) throw new Problem(409, "not-connectable", "Conflict", `${m.def.name} has no connect flow`);
    const draft: AuditDraft = { target: m.def.name, detail: { module: m.def.name } };
    let dropped: Record<string, unknown> | null = null;
    const { body } = await adminWrite(c, "module disconnect", draft, false, async (tx) => {
      const out = await dropConnect(tx, h, m);
      dropped = out.credentials;
      draft.detail.changed = out.changed;
      const row = await findState(tx, m.def.name);
      if (!row) throw noSuchModule();
      return { status: 200, body: { row } };
    });
    const row = (body as { row: ModuleStateRow }).row;
    if (dropped && flow.disconnect) {
      try {
        await flow.disconnect({ credentials: dropped, settings: h.settingsOf(m, row) });
      } catch (err) {
        console.warn(
          `module ${m.def.name}: revoking at the outside system failed (${err instanceof Error ? err.name : "error"})`,
        );
      }
    }
    return c.json(presentModule(m, row, c.get("scopePrefix")), 200);
  });
}
