import { z } from "zod";
import { EMAIL_KEY_MAX } from "../../auth/accountLimit.js";
import { ROLES, type Role } from "../../auth/roles.js";
import { USERNAME_RE } from "../../auth/users.js";
import { isReservedEmail } from "../../core/auth/email.js";
import { isScope, SCOPE, SCOPE_CATALOG, type Scope } from "../../core/auth/scopes.js";
import { refused, usage } from "../errors.js";
import { stripControls } from "../output.js";

// Argument checks. A bad value is a usage error and is not repeated back, since
// it may be a secret typed in the wrong place.

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_MAX = 200;

export function usernameArg(value: string | undefined): string {
  if (value === undefined) throw usage("--username is required");
  if (!USERNAME_RE.test(value)) throw usage("--username must be 3 to 64 characters from a-z 0-9 . _ -");
  // <user> accepts an id, so a username must not be able to look like one.
  if (UUID_RE.test(value)) throw usage("--username must not have the form of a user id");
  return value;
}

export function nameArg(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const name = value.trim();
  if (!name || name.length > NAME_MAX || stripControls(name) !== name) {
    throw usage(`--name must be 1 to ${NAME_MAX} printable characters`);
  }
  return name;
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

// A catalog name, alone or with the configured prefix. No wildcard.
export function scopeArgs(values: readonly string[], prefix: string): Scope[] {
  const scopes = values.map((value) => {
    const name = value.startsWith(prefix) ? value.slice(prefix.length) : value;
    if (isScope(name)) return name;
    const shown = /^(?=.*[:*])[a-z0-9:*._-]{1,80}$/.test(value) ? ` ${value}` : "";
    throw usage(`unknown scope${shown}; scopes are listed in docs/scopes.md, and wildcards are not accepted`);
  });
  return [...new Set(scopes)];
}

// What the CLI may add to a user on top of their roles.
export function assertGrantable(scopes: readonly Scope[], allowPrivileged: boolean): void {
  for (const scope of scopes) {
    // The owner role is the only route to it, so owner protection sees every owner.
    if (scope === SCOPE.systemAdmin) {
      throw refused("owner-only-scope", `${scope} comes only with the owner role`);
    }
    const def = SCOPE_CATALOG[scope];
    if (def.backlog || def.retired || def.heldByNone || def.serviceAccountsOnly) {
      throw refused("unavailable-scope", `${scope} cannot be granted to a user`);
    }
  }
  if (!allowPrivileged && scopes.includes(SCOPE.usersWrite)) {
    throw refused(
      "privileged-scope",
      `${SCOPE.usersWrite} is privileged; add --allow-privileged to grant it`,
    );
  }
}
