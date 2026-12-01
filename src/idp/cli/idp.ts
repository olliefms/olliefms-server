import { type AuditDraft, audited } from "../../cli/audit.js";
import type { Command } from "../../cli/runner.js";
import { createAuthServer, keyGraceSeconds } from "../authServer.js";
import { keySecret, rotateSigningKey } from "../keys.js";

// The authorization server's own commands.

const keyRotate: Command = {
  name: "idp key rotate",
  synopsis: "",
  summary:
    "Make a new signing key for IDP_SIGNING_ALG and retire the others. A retired key stays published " +
    "until every token it signed has expired. Also the fix when AUTH_SECRET or IDP_SIGNING_ALG changed.",
  prepare(_input, { config }) {
    const idp = config.idp;
    // builtinOnly refuses this in external mode before prepare runs.
    if (!idp) throw new Error("idp key rotate needs built-in mode");
    return async ({ db }) => {
      const secret = await keySecret(createAuthServer(db, config, { quiet: true }));
      const draft: AuditDraft = { target: null, detail: {} };
      const rotation = await audited(db, "idp key rotate", draft, async (tx) => {
        const done = await rotateSigningKey(tx, secret, config);
        Object.assign(draft.detail, { kid: done.kid, alg: done.alg, retired: done.retired });
        draft.target = done.kid;
        return done;
      });
      const until = new Date(Date.now() + keyGraceSeconds(idp) * 1000).toISOString();
      return {
        data: { kid: rotation.kid, alg: rotation.alg, retired: rotation.retired, publishedUntil: until },
        text: [
          `new signing key ${rotation.kid} (${rotation.alg})`,
          rotation.retired.length === 0
            ? "no other key was signing"
            : `retired ${rotation.retired.length} key(s); they stay published until ${until}`,
          "running servers see the new key within a minute; no restart is needed",
        ],
      };
    };
  },
};

export const idpCommands: readonly Command[] = [keyRotate];
