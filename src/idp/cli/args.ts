import { z } from "zod";
import { UUID_RE } from "../../cli/args.js";
import { refused, usage } from "../../cli/errors.js";
import { isReservedEmail, SCOPE, type Scope, scopeDef } from "../../core/auth/public.js";
import { EMAIL_KEY_MAX } from "../accountLimit.js";
import { ROLES, type Role } from "../roles.js";
import { USERNAME_RE } from "../users.js";

// The built-in accounts' argument checks: usernames, addresses, roles and the
// scopes a user may be granted. A bad value is a usage error and is not repeated
// back, since it may be a secret typed in the wrong place.

export function usernameArg(value: string | undefined): string {
  if (value === undefined) throw usage("--username is required");
  if (!USERNAME_RE.test(value)) throw usage("--username must be 3 to 64 characters from a-z 0-9 . _ -");
  // <user> accepts an id, so a username must not be able to look like one.
  if (UUID_RE.test(value)) throw usage("--username must not have the form of a user id");
  return value;
}

// A reserved address passes here: it is refused, and audited, when the command runs.
export function emailArg(value: string | undefined): string | undefined {
  if (value === undefined || isReservedEmail(value)) return value;
  if (value.length > EMAIL_KEY_MAX || !z.string().email().safeParse(value).success) {
    throw usage("--email is not a valid address");
  }
  return value.toLowerCase();
}

export function assertUsableEmail(email: string | undefined): void {
  if (email !== undefined && isReservedEmail(email)) {
    throw refused("reserved-email", "addresses in the .invalid domain are reserved; leave --email out");
  }
}

export function roleArg(value: string): Role {
  const role = ROLES.find((r) => r === value);
  if (!role) throw usage(`unknown role; the roles are ${ROLES.join(", ")}`);
  return role;
}

export const roleArgs = (values: readonly string[]): Role[] => [...new Set(values.map(roleArg))];

// What the CLI may add to a user on top of their roles.
export function assertGrantable(scopes: readonly Scope[], allowPrivileged: boolean): void {
  for (const scope of scopes) {
    // The owner role is the only route to it, so owner protection sees every owner.
    if (scope === SCOPE.systemAdmin) {
      throw refused("owner-only-scope", `${scope} comes only with the owner role`);
    }
    const def = scopeDef(scope);
    if (def.operatorOnly) {
      throw refused(
        "operator-scope",
        `${scope} is the server operator's: only a service account made with the CLI may hold it`,
      );
    }
    if (def.backlog || def.retired || def.heldByNone || def.serviceAccountsOnly) {
      throw refused("unavailable-scope", `${scope} cannot be granted to a user`);
    }
  }
  const privileged = [SCOPE.usersWrite, SCOPE.companyExport, SCOPE.companyImport].find((s) =>
    scopes.includes(s),
  );
  if (!allowPrivileged && privileged) {
    throw refused("privileged-scope", `${privileged} is privileged; add --allow-privileged to grant it`);
  }
}
