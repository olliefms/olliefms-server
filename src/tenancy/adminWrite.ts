import type { Context } from "hono";
import {
  type AuditDraft,
  type AuditedCommand,
  apiActor,
  isRefusal,
  recordAudit,
  recordRefusal,
} from "../cli/audit.js";
import { assertStillHolds, currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, type SignedIn, signInRequired } from "../core/auth/principal.js";
import type { Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { forbidden, notFound, Problem } from "../http/problems.js";

// A person or a service. A device administers nothing, whatever it holds.
export const administrator = (c: Context<PrincipalEnv>): SignedIn => {
  const p = c.get("principal");
  if (p.kind === "anonymous") throw signInRequired(c);
  if (p.kind === "device") throw forbidden("A device credential cannot administer the server or a company");
  return p;
};

export type AuditEntry = { command: AuditedCommand; draft: AuditDraft };

// One write: the caller's authority now, the change and an admin_audit row for
// each entry in one transaction; a refusal recorded after the rollback.
export function adminWriter(deps: Pick<AppDeps, "db" | "builtin">) {
  return async function adminWrite<T>(
    c: Context<PrincipalEnv>,
    scope: Scope,
    entries: readonly AuditEntry[],
    change: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    const p = administrator(c);
    const actor = apiActor(p);
    for (const { draft } of entries) draft.detail.credentialKind = p.kind;
    try {
      return await deps.db.transaction(
        async (tx) => {
          const current = await currentAuthority(tx, deps.builtin, p);
          assertStillHolds(current, scope, c.get("scopePrefix"));
          const out = await change(tx);
          for (const { command, draft } of entries)
            await recordAudit(tx, command, draft, { result: "ok" }, actor);
          return out;
        },
        { isolationLevel: "read committed" },
      );
    } catch (err) {
      const problem =
        err instanceof Problem
          ? err
          : isRefusal(err)
            ? err.code === "not_found"
              ? notFound("Tenant not found")
              : new Problem(409, err.reason ?? "conflict", "Conflict", err.message)
            : null;
      if (!problem) throw err;
      for (const { command, draft } of entries)
        await recordRefusal(deps.db, command, draft, problem.slug, actor);
      throw problem;
    }
  };
}
