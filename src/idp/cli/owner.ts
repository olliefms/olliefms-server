import { nameArg } from "../../cli/args.js";
import { audited } from "../../cli/audit.js";
import { failed, refused } from "../../cli/errors.js";
import { presentUser } from "../../cli/output.js";
import type { Command } from "../../cli/runner.js";
import { anyOwnerExists, lockOwners, OWNER_ROLE } from "../ownerProtection.js";
import { createAccount, passwordLimits, signInWarnings } from "./accounts.js";
import { assertUsableEmail, emailArg, usernameArg } from "./args.js";
import { passwordSource, readPassword } from "./password.js";

export const createOwner: Command = {
  name: "create-owner",
  synopsis: "--username U [--name N] [--email E] [--password-file F | --prompt] [--if-none]",
  summary:
    "Create the first owner. Refused when any user holds the owner role; with --if-none that does nothing.",
  options: {
    username: { type: "string" },
    name: { type: "string" },
    email: { type: "string" },
    "password-file": { type: "string" },
    prompt: { type: "boolean" },
    "if-none": { type: "boolean" },
  },
  prepare(input, { config, io }) {
    const username = usernameArg(input.string("username"));
    const displayName = nameArg(input.string("name"));
    const email = emailArg(input.string("email"));
    const source = passwordSource(io, { file: input.string("password-file"), prompt: input.flag("prompt") });
    const ifNone = input.flag("if-none");
    return async ({ db }) => {
      // Checked again under the lock. This only avoids asking for, or reading, a
      // password that will not be used.
      const password = (await anyOwnerExists(db))
        ? undefined
        : await readPassword(source, io, await passwordLimits(db, config));
      const draft = {
        target: username,
        detail: { username, roles: [OWNER_ROLE] } as Record<string, unknown>,
      };
      const user = await audited(db, "create-owner", draft, async (tx) => {
        await lockOwners(tx);
        if (await anyOwnerExists(tx)) {
          if (!ifNone) {
            throw refused(
              "owner-exists",
              "an owner already exists; `olliefms user role add <user> owner` adds another",
            );
          }
          draft.detail.created = false;
          return null;
        }
        assertUsableEmail(email);
        if (password === undefined) throw failed("the owners changed while this ran; run it again");
        const created = await createAccount(tx, config, {
          username,
          password,
          roles: [OWNER_ROLE],
          ...(displayName !== undefined ? { displayName } : {}),
          ...(email !== undefined ? { email } : {}),
        });
        draft.target = created.id;
        Object.assign(draft.detail, { userId: created.id, created: true });
        return created;
      });
      if (!user) return { data: { created: false }, text: [] };
      return {
        data: { created: true, user: presentUser(user) },
        text: [`created owner ${username} (${user.id})`],
        warnings: signInWarnings(config),
      };
    };
  },
};
