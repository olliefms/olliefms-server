import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import {
  type AuditDraft,
  type AuditedCommand,
  apiActor,
  isRefusal,
  recordAudit,
  recordRefusal,
} from "../../cli/audit.js";
import type { CliError } from "../../cli/errors.js";
import { assertStillHolds, type PrincipalEnv, type Scope, withEntitlement } from "../../core/auth/public.js";
import type { Tx } from "../../db/client.js";
import { type IdempotentResult, replayOrRun } from "../../http/idempotency.js";
import {
  conflict,
  forbidden,
  lastOwner,
  notFound,
  Problem,
  principalDisabled,
  unauthenticated,
} from "../../http/problems.js";
import { entitlementOf } from "../authority.js";
import type { IdpDeps } from "../deps.js";

// What the admin API's routes (/v1/idp/users, /v1/idp/clients) share: the
// caller, the problem each refusal of the shared account and client
// operations becomes, and one mutating call with its one admin_audit row.

export type AdminCaller = Exclude<PrincipalEnv["Variables"]["principal"], { kind: "anonymous" | "device" }>;

// A person or a service. A device is refused whatever scopes it holds.
export function adminCaller(c: Context<PrincipalEnv>, what: string): AdminCaller {
  const p = c.get("principal");
  if (p.kind === "anonymous") throw c.get("authError") ?? unauthenticated("Sign in required");
  if (p.kind === "device") throw forbidden(`A device credential cannot manage ${what}`);
  return p;
}

const refusalProblem = (status: number, slug: string, title: string, detail: string) =>
  new Problem(status, slug, title, detail);

// The shared operations' refusals (src/idp/accountOps.ts, src/idp/links.ts,
// the client commands), by their stable reason.
export function problemOf(err: CliError): Problem {
  const reason = err.reason ?? "";
  switch (reason) {
    case "user-not-found":
      return notFound("User not found");
    case "client-not-found":
    case "service-account-not-found":
      return notFound("Client not found");
    case "last-owner":
      return lastOwner();
    case "username-taken":
    case "email-taken":
    case "account-inactive":
    case "local-sign-in-disabled":
    case "public-client":
    case "service-account":
    case "service-principal-missing":
    case "secret-key-missing":
    case "company-sign-in-unproven":
    case "administrator-needs-own-sign-in":
      return refusalProblem(409, reason, "Conflict", err.message);
    case "reserved-email":
    case "owner-only-scope":
    case "unavailable-scope":
    case "privileged-scope":
    case "operator-scope":
    case "no-scope":
    case "company-sign-in-off":
    case "client-secret-needed":
      return refusalProblem(422, reason, "Unprocessable Content", err.message);
    default:
      return conflict(err.message);
  }
}

// One mutating call and its one admin_audit row, command and detail as the CLI
// writes them, with os_user "(api)" and the caller's principal: in the change's
// transaction (read committed: owner protection depends on it), or on its own
// once a refusal has rolled that back. A replayed response writes none, and
// neither does a failure that is not a refusal. With idempotent false the
// route refuses Idempotency-Key in its middleware (its answer is a secret) and
// runs in a plain transaction.
//
// The caller acts with its authority now (callerNow), judged first in the
// transaction: change is given that principal, never the one the request
// resolved, and scope is the route's, judged again on it.
export async function adminChange(
  deps: IdpDeps,
  c: Context<PrincipalEnv>,
  p: AdminCaller,
  spec: { command: AuditedCommand; draft: AuditDraft; path: string; idempotent: boolean; scope: Scope },
  change: (tx: Tx, current: AdminCaller) => Promise<IdempotentResult>,
): Promise<IdempotentResult> {
  const { command, draft } = spec;
  // The kind of credential that acted. Never the credential itself.
  draft.detail.credentialKind = p.kind;
  const actor = apiActor(p);
  const prefix = deps.config.scopePrefix;
  const now = (tx: Tx) => callerNow(tx, p, spec.scope, prefix);
  const run = async (tx: Tx, current: AdminCaller) => {
    const result = await change(tx, current);
    await recordAudit(tx, command, draft, { result: "ok" }, actor);
    return result;
  };
  const isolation = { isolationLevel: "read committed" } as const;
  try {
    return spec.idempotent
      ? await replayOrRun(
          deps.db,
          c.req.header("idempotency-key"),
          p,
          c.req.method,
          spec.path,
          run,
          isolation,
          now,
        )
      : await deps.db.transaction(async (tx) => run(tx, await now(tx)), isolation);
  } catch (err) {
    const problem = err instanceof Problem ? err : isRefusal(err) ? problemOf(err) : null;
    if (!problem) throw err;
    await recordRefusal(deps.db, command, draft, problem.slug, actor);
    throw problem;
  }
}

// The caller's authority now: its scopes cut down to its account's current
// entitlement, the account active, and the route's scope still held
// (src/core/auth/authority.ts). First in the transaction: it takes the owner
// lock, then share locks the caller's own rows.
export async function callerNow(tx: Tx, p: AdminCaller, scope: Scope, prefix: string): Promise<AdminCaller> {
  const entitled = await entitlementOf(tx, p.principalId, prefix);
  if (entitled === null) throw principalDisabled();
  const current = withEntitlement(p, entitled);
  assertStillHolds(current, scope, prefix);
  return current;
}

// A read the route's scope guards, judged on the caller's authority now: the
// system:admin reads.
export async function judgedRead(deps: IdpDeps, p: AdminCaller, scope: Scope): Promise<AdminCaller> {
  return deps.db.transaction((tx) => callerNow(tx, p, scope, deps.config.scopePrefix), {
    isolationLevel: "read committed",
  });
}

const NO_IDEMPOTENCY =
  "This route's response holds a secret, which is never stored for replay; send it without Idempotency-Key";

export const refuseIdempotencyKey = () =>
  createMiddleware<PrincipalEnv>(async (c, next) => {
    if (c.req.header("idempotency-key") !== undefined) {
      throw new Problem(400, "validation", "Validation Failed", NO_IDEMPOTENCY);
    }
    return next();
  });

export const problemResponse = (description: string) => ({
  description,
  content: {
    "application/problem+json": {
      schema: z.object({
        type: z.string(),
        title: z.string(),
        status: z.number().int(),
        detail: z.string().optional(),
      }),
    },
  },
});
