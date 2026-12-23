import type { Context } from "hono";
import {
  type AuditDraft,
  type AuditedCommand,
  apiActor,
  recordAudit,
  recordRefusal,
} from "../../cli/audit.js";
import type { Tx } from "../../db/client.js";
import { Problem } from "../../http/problems.js";
import { assertCanManageDevices } from "../../policy/devices.js";
import { assertStillHolds, currentAuthority } from "../auth/authority.js";
import { isSignedIn, type PrincipalEnv, type SignedIn, signInRequired } from "../auth/principal.js";
import { SCOPE } from "../auth/scopes.js";
import type { AppDeps } from "./deps.js";

// One write under devices:write, by a person or a service and never a device:
// the caller's authority now, the change and its admin_audit row in one
// transaction; a refusal is recorded on its own after the rollback. change may
// fill the draft in as it learns what it touched.
export async function deviceWrite<T>(
  c: Context<PrincipalEnv>,
  deps: AppDeps,
  command: AuditedCommand,
  draft: AuditDraft,
  change: (tx: Tx, current: SignedIn, p: SignedIn) => Promise<T>,
): Promise<T> {
  const p = c.get("principal");
  if (!isSignedIn(p)) throw signInRequired(c);
  const actor = apiActor(p);
  draft.detail.credentialKind = p.kind;
  try {
    assertCanManageDevices(p);
    return await deps.db.transaction(
      async (tx) => {
        const current = await currentAuthority(tx, deps.builtin, p);
        assertStillHolds(current, SCOPE.devicesWrite, c.get("scopePrefix"));
        const out = await change(tx, current, p);
        await recordAudit(tx, command, draft, { result: "ok" }, actor);
        return out;
      },
      { isolationLevel: "read committed" },
    );
  } catch (err) {
    if (err instanceof Problem) await recordRefusal(deps.db, command, draft, err.slug, actor);
    throw err;
  }
}
