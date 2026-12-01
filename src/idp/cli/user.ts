import { and, arrayContains, asc, eq, sql } from "drizzle-orm";
import { nameArg, scopeArgs, UUID_RE } from "../../cli/args.js";
import { type AuditedCommand, audited } from "../../cli/audit.js";
import { failed, notFound, refused, usage } from "../../cli/errors.js";
import { effectiveStatus, list, presentUser, table, type UserRecord } from "../../cli/output.js";
import type { Command, Input } from "../../cli/runner.js";
import {
  builtinPrincipalOf,
  covers,
  isReservedEmail,
  isScope,
  NOTHING_REVOKED,
  revokeUserCredentials,
} from "../../core/auth/public.js";
import type { Db, Tx } from "../../db/client.js";
import {
  account as accountTable,
  passkey as passkeyTable,
  session as sessionTable,
  user as userTable,
} from "../../db/schema/auth.js";
import { principal as principalTable } from "../../db/schema/index.js";
import { accountActive } from "../account.js";
import { clearIdentifier, signInFailureKey } from "../accountLimit.js";
import { lockOwners, OWNER_ROLE, removesLastActiveOwner, type Standing } from "../ownerProtection.js";
import { entitledScopes, type Role, roleScopes } from "../roles.js";
import {
  authOn,
  createAccount,
  findUser,
  lockUser,
  passwordLimits,
  requireUser,
  revocation,
  revocationLines,
  setAccountStatus,
  signInWarnings,
  USER_COLUMNS,
  updateUser,
  userDraft,
} from "./accounts.js";
import { assertGrantable, assertUsableEmail, emailArg, roleArg, roleArgs, usernameArg } from "./args.js";
import { passwordSource, readPassword } from "./password.js";

// The first positional. The runner has checked it is there.
const userRef = (input: Input) => input.positionals[0] ?? "";

// What owner protection weighs: a user counts as active only when both statuses are.
const standing = (user: UserRecord): Standing => ({ roles: user.roles, status: effectiveStatus(user) });

async function keepAnOwner(tx: Tx, userId: string, before: Standing, after: Standing) {
  if (await removesLastActiveOwner(tx, userId, before, after)) {
    throw refused("last-owner", "that would leave no active owner");
  }
}

const hasPassword = async (store: Db | Tx, userId: string) =>
  (
    await store
      .select({ password: accountTable.password })
      .from(accountTable)
      .where(and(eq(accountTable.userId, userId), eq(accountTable.providerId, "credential")))
  ).some((row) => Boolean(row.password));

const add: Command = {
  name: "user add",
  synopsis:
    "--username U --role R... [--scope S...] [--name N] [--email E [--email-verified]] " +
    "[--password-file F] [--allow-privileged]",
  summary: "Create a user. Repeat --role and --scope for each value.",
  options: {
    username: { type: "string" },
    name: { type: "string" },
    email: { type: "string" },
    "email-verified": { type: "boolean" },
    role: { type: "string", multiple: true },
    scope: { type: "string", multiple: true },
    "allow-privileged": { type: "boolean" },
    "password-file": { type: "string" },
  },
  prepare(input, { config, io }) {
    const username = usernameArg(input.string("username"));
    const displayName = nameArg(input.string("name"));
    const email = emailArg(input.string("email"));
    const emailVerified = input.flag("email-verified");
    if (emailVerified && email === undefined) throw usage("--email-verified needs --email");
    const roles = roleArgs(input.strings("role"));
    if (!roles.length) throw usage("at least one --role is required");
    const extraScopes = scopeArgs(input.strings("scope"), config.scopePrefix);
    const allowPrivileged = input.flag("allow-privileged");
    const source = passwordSource(io, { file: input.string("password-file") });
    return async ({ db }) => {
      const password = await readPassword(source, io, await passwordLimits(db, config));
      const draft = {
        target: username,
        detail: { username, roles, extraScopes, emailVerified, allowPrivileged } as Record<string, unknown>,
      };
      const user = await audited(db, "user add", draft, async (tx) => {
        if (roles.includes(OWNER_ROLE)) await lockOwners(tx);
        assertUsableEmail(email);
        assertGrantable(extraScopes, allowPrivileged);
        const created = await createAccount(tx, config, {
          username,
          password,
          roles,
          extraScopes,
          emailVerified,
          ...(displayName !== undefined ? { displayName } : {}),
          ...(email !== undefined ? { email } : {}),
        });
        draft.target = created.id;
        draft.detail.userId = created.id;
        return created;
      });
      return {
        data: { user: presentUser(user) },
        text: [`created user ${username} (${user.id})`],
        warnings: signInWarnings(config),
      };
    };
  },
};

const STATUSES = ["active", "disabled"];

const listUsers: Command = {
  name: "user list",
  synopsis: "[--status active|disabled] [--role R]",
  summary:
    "List users. active means the user and its principal are both active; disabled matches every other user.",
  options: { status: { type: "string" }, role: { type: "string" } },
  prepare(input) {
    const status = input.string("status");
    if (status !== undefined && !STATUSES.includes(status))
      throw usage("--status must be active or disabled");
    const wanted = input.string("role");
    const role: Role | undefined = wanted === undefined ? undefined : roleArg(wanted);
    return async ({ db }) => {
      const rows = await db
        .select({ ...USER_COLUMNS, principalId: principalTable.id, principalStatus: principalTable.status })
        .from(userTable)
        .leftJoin(principalTable, builtinPrincipalOf(userTable.id))
        .where(
          and(
            status === "active" ? accountActive : undefined,
            // "is not true", so a missing principal counts as not active.
            status === "disabled" ? sql`(${accountActive}) is not true` : undefined,
            role ? arrayContains(userTable.roles, [role]) : undefined,
          ),
        )
        .orderBy(asc(userTable.username), asc(userTable.id));
      const users = rows.map(presentUser);
      return {
        data: { users },
        text: table([
          ["USERNAME", "STATUS", "ROLES", "EMAIL", "ID"],
          ...users.map((u) => [u.username ?? "-", u.status, u.roles.join(",") || "-", u.email ?? "-", u.id]),
        ]),
      };
    };
  },
};

const show: Command = {
  name: "user show",
  synopsis: "<user>",
  summary: "Show one user and how many credentials they hold.",
  args: [1, 1],
  prepare(input) {
    return async ({ db }) => {
      const record = await requireUser(db, userRef(input));
      const user = {
        ...presentUser(record),
        hasPassword: await hasPassword(db, record.id),
        passkeys: await db.$count(passkeyTable, eq(passkeyTable.userId, record.id)),
        sessions: await db.$count(sessionTable, eq(sessionTable.userId, record.id)),
      };
      return {
        data: { user },
        text: table([
          ["id", user.id],
          ["username", user.username ?? "-"],
          ["name", user.name],
          ["email", user.email ? `${user.email}${user.emailVerified ? " (verified)" : ""}` : "(none)"],
          [
            "status",
            "userStatus" in user
              ? `${user.status} (user: ${user.userStatus}, principal: ${user.principalStatus ?? "none"})`
              : user.status,
          ],
          ["roles", list(user.roles)],
          ["extra scopes", list(user.extraScopes)],
          ["password", user.hasPassword ? "set" : "not set"],
          ["passkeys", String(user.passkeys)],
          ["sessions", String(user.sessions)],
          ["created", user.createdAt.toISOString()],
          ["updated", user.updatedAt.toISOString()],
        ]),
      };
    };
  },
};

const disable: Command = {
  name: "user disable",
  synopsis: "<user> [--reason T]",
  summary: "Disable a user and sign them out everywhere. The reason is audited.",
  options: { reason: { type: "string" } },
  args: [1, 1],
  prepare(input) {
    const ref = userRef(input);
    const reason = input.string("reason");
    return async ({ db }) => {
      const draft = userDraft(ref, { reason });
      const done = await audited(db, "user disable", draft, async (tx) => {
        await lockOwners(tx);
        const user = await lockUser(tx, ref, draft);
        await keepAnOwner(tx, user.id, standing(user), { roles: user.roles, status: "disabled" });
        const updated = await setAccountStatus(tx, user, "disabled");
        const removed = revocation(await revokeUserCredentials(tx, user.id, { consents: true }));
        Object.assign(draft.detail, { previousStatus: effectiveStatus(user), ...removed });
        return { user: updated, removed };
      });
      return {
        data: { user: presentUser(done.user), ...done.removed },
        text: [`disabled ${done.user.username}`, ...revocationLines(done.removed)],
      };
    };
  },
};

// A request in flight during `user disable` can commit a credential after it.
// Nothing legitimate is created while a user is not active, so enable signs such
// a user out again before they become usable. Enabling an active user removes
// nothing. A user is not active while either status is not.
const enable: Command = {
  name: "user enable",
  synopsis: "<user>",
  summary: "Set a user active, signing a disabled one out everywhere first.",
  args: [1, 1],
  prepare(input) {
    const ref = userRef(input);
    return async ({ db }) => {
      const draft = userDraft(ref);
      const done = await audited(db, "user enable", draft, async (tx) => {
        const user = await lockUser(tx, ref, draft);
        const updated = await setAccountStatus(tx, user, "active");
        const counts =
          effectiveStatus(user) === "active" ? NOTHING_REVOKED : await revokeUserCredentials(tx, user.id);
        const removed = revocation(counts);
        Object.assign(draft.detail, { previousStatus: effectiveStatus(user), ...removed });
        return { user: updated, removed };
      });
      return {
        data: { user: presentUser(done.user), ...done.removed },
        text: [`enabled ${done.user.username}`, ...revocationLines(done.removed)],
      };
    };
  },
};

type RoleChange = (held: string[], named: Role[]) => string[];

function roleCommand(
  verb: "set" | "add" | "remove",
  summary: string,
  change: RoleChange,
  // Whether this change can take the owner role away or create the first owner,
  // so it needs the owner lock.
  needsOwnerLock: (named: Role[]) => boolean,
): Command {
  const name: AuditedCommand = `user role ${verb}`;
  return {
    name,
    synopsis: "<user> <role>...",
    summary,
    args: [2, Number.POSITIVE_INFINITY],
    prepare(input) {
      const ref = userRef(input);
      const roles = roleArgs(input.positionals.slice(1));
      return async ({ db }) => {
        const draft = userDraft(ref, { roles });
        const user = await audited(db, name, draft, async (tx) => {
          if (needsOwnerLock(roles)) await lockOwners(tx);
          const held = await lockUser(tx, ref, draft);
          const after = change(held.roles, roles);
          await keepAnOwner(tx, held.id, standing(held), { roles: after, status: effectiveStatus(held) });
          Object.assign(draft.detail, { before: held.roles, after });
          return updateUser(tx, held.id, { roles: after });
        });
        return {
          data: { user: presentUser(user) },
          text: [`${user.username} now has roles: ${list(user.roles)}`],
        };
      };
    },
  };
}

const always = () => true;
const roleSet = roleCommand("set", "Replace a user's roles.", (_held, named) => named, always);
const roleAdd = roleCommand(
  "add",
  "Add roles to a user.",
  (held, named) => [...new Set([...held, ...named])],
  (named) => named.includes(OWNER_ROLE),
);
const roleRemove = roleCommand(
  "remove",
  "Remove roles from a user.",
  (held, named) => held.filter((r) => !(named as string[]).includes(r)),
  always,
);

const scopeGrant: Command = {
  name: "user scope grant",
  synopsis: "<user> <scope>... [--allow-privileged]",
  summary: "Add extra scopes on top of a user's roles.",
  options: { "allow-privileged": { type: "boolean" } },
  args: [2, Number.POSITIVE_INFINITY],
  prepare(input, { config }) {
    const ref = userRef(input);
    const scopes = scopeArgs(input.positionals.slice(1), config.scopePrefix);
    const allowPrivileged = input.flag("allow-privileged");
    return async ({ db }) => {
      const draft = userDraft(ref, { scopes, allowPrivileged });
      const user = await audited(db, "user scope grant", draft, async (tx) => {
        const held = await lockUser(tx, ref, draft);
        assertGrantable(scopes, allowPrivileged);
        const before = held.extraScopes ?? [];
        const after = [...new Set([...before, ...scopes])];
        Object.assign(draft.detail, { before, after });
        return updateUser(tx, held.id, { extraScopes: after });
      });
      const extraScopes = user.extraScopes ?? [];
      return {
        data: { user: presentUser(user), extraScopes },
        text: [`${user.username} now has extra scopes: ${list(extraScopes)}`],
      };
    };
  },
};

const scopeRevoke: Command = {
  name: "user scope revoke",
  synopsis: "<user> <scope>...",
  summary: "Remove stored extra scopes, including values that could no longer be granted.",
  args: [2, Number.POSITIVE_INFINITY],
  prepare(input, { config }) {
    const ref = userRef(input);
    const values = [...new Set(input.positionals.slice(1))];
    const prefix = config.scopePrefix;
    return async ({ db }) => {
      const draft = userDraft(ref);
      const done = await audited(db, "user scope revoke", draft, async (tx) => {
        const held = await lockUser(tx, ref, draft);
        const before = held.extraScopes ?? [];
        // A value matches what is stored as typed, or with the prefix taken off.
        const wanted = values.map((value) => {
          const short = value.startsWith(prefix) ? value.slice(prefix.length) : value;
          const stored = before.filter((s) => s === value || s === short);
          return { stored, scope: isScope(short) ? short : undefined };
        });
        // Only stored values and catalog names are recorded: what was typed may be anything.
        draft.detail.scopes = wanted.flatMap((w) => (w.stored.length ? w.stored : (w.scope ?? [])));
        if (wanted.some((w) => !w.stored.length && !w.scope)) {
          throw notFound(
            "scope-not-found",
            "a value is neither stored on this user nor a scope; nothing was removed",
          );
        }
        const removed = [...new Set(wanted.flatMap((w) => w.stored))];
        const notStored = wanted.flatMap((w) => (!w.stored.length && w.scope ? [w.scope] : []));
        const after = before.filter((s) => !removed.includes(s));
        Object.assign(draft.detail, { before, after });
        const user = await updateUser(tx, held.id, { extraScopes: after });
        return { user, removed, notStored };
      });
      const extraScopes = done.user.extraScopes ?? [];
      const fromRoles = done.user.roles.flatMap(roleScopes);
      const stillHeld = [...done.removed, ...done.notStored]
        .filter(isScope)
        .filter((s) => covers(fromRoles, s));
      return {
        data: {
          user: presentUser(done.user),
          extraScopes,
          removed: done.removed,
          notStored: done.notStored,
        },
        text: [
          `removed: ${list(done.removed)}`,
          ...(done.notStored.length ? [`not stored: ${list(done.notStored)}`] : []),
          `extra scopes: ${list(extraScopes)}`,
        ],
        warnings: stillHeld.map((s) => `${s} is still granted by a role`),
      };
    };
  },
};

const scopeList: Command = {
  name: "user scope list",
  synopsis: "<user>",
  summary: "Show the scopes a user's roles give and the extra scopes stored on them.",
  args: [1, 1],
  prepare(input) {
    return async ({ db }) => {
      const user = await requireUser(db, userRef(input));
      const roleDerived = entitledScopes(user.roles, []);
      const extraScopes = user.extraScopes ?? [];
      const effectiveScopes = entitledScopes(user.roles, extraScopes);
      return {
        data: {
          user: presentUser(user),
          roles: user.roles,
          roleScopes: roleDerived,
          extraScopes,
          effectiveScopes,
        },
        text: [
          `roles: ${list(user.roles)}`,
          "from roles:",
          ...roleDerived.map((s) => `  ${s}`),
          "extra:",
          ...extraScopes.map((s) => `  ${s}${isScope(s) ? "" : "  (not a scope: grants nothing)"}`),
        ],
      };
    };
  },
};

const passwordSet: Command = {
  name: "user password set",
  synopsis: "<user> [--password-file F]",
  summary: "Set a user's password and sign them out everywhere.",
  options: { "password-file": { type: "string" } },
  args: [1, 1],
  prepare(input, { config, io }) {
    const ref = userRef(input);
    const source = passwordSource(io, { file: input.string("password-file") });
    return async ({ db }) => {
      // Not asked for when there is nobody to give it to.
      const password = (await findUser(db, ref))
        ? await readPassword(source, io, await passwordLimits(db, config))
        : undefined;
      const draft = userDraft(ref);
      const done = await audited(db, "user password set", draft, async (tx) => {
        const user = await lockUser(tx, ref, draft);
        if (password === undefined) throw failed("the user changed while this ran; run it again");
        const ctx = await authOn(tx, config).$context;
        const hash = await ctx.password.hash(password);
        // By row id: sign-in reads any credential row of the user.
        const rows = await tx
          .select({ id: accountTable.id })
          .from(accountTable)
          .where(and(eq(accountTable.userId, user.id), eq(accountTable.providerId, "credential")));
        for (const row of rows) await ctx.internalAdapter.updateAccount(row.id, { password: hash });
        if (!rows.length) {
          await ctx.internalAdapter.linkAccount({
            userId: user.id,
            providerId: "credential",
            accountId: user.id,
            password: hash,
          });
        }
        const removed = revocation(await revokeUserCredentials(tx, user.id));
        Object.assign(draft.detail, { credentialCreated: !rows.length, ...removed });
        return { user, removed };
      });
      return {
        data: { user: presentUser(done.user), ...done.removed },
        text: [`password set for ${done.user.username}`, ...revocationLines(done.removed)],
        warnings: signInWarnings(config),
      };
    };
  },
};

const passkeyList: Command = {
  name: "user passkey list",
  synopsis: "<user>",
  summary: "List a user's passkeys: id, name and date.",
  args: [1, 1],
  prepare(input) {
    return async ({ db }) => {
      const user = await requireUser(db, userRef(input));
      const passkeys = await db
        .select({ id: passkeyTable.id, name: passkeyTable.name, createdAt: passkeyTable.createdAt })
        .from(passkeyTable)
        .where(eq(passkeyTable.userId, user.id))
        .orderBy(asc(passkeyTable.createdAt), asc(passkeyTable.id));
      return {
        data: { user: presentUser(user), passkeys },
        text: table([
          ["ID", "NAME", "CREATED"],
          ...passkeys.map((p) => [p.id, p.name ?? "-", p.createdAt?.toISOString() ?? "-"]),
        ]),
      };
    };
  },
};

const passkeyReset: Command = {
  name: "user passkey reset",
  synopsis: "<user> [--credential ID]",
  summary: "Delete one or all of a user's passkeys and sign them out everywhere.",
  options: { credential: { type: "string" } },
  args: [1, 1],
  prepare(input, { config }) {
    const ref = userRef(input);
    const credential = input.string("credential");
    return async ({ db }) => {
      // Recorded only in the form of an id.
      const draft = userDraft(ref, {
        credential: credential !== undefined && UUID_RE.test(credential) ? credential : undefined,
      });
      const done = await audited(db, "user passkey reset", draft, async (tx) => {
        const user = await lockUser(tx, ref, draft);
        const missing = () => notFound("passkey-not-found", "this user has no passkey with that id");
        if (credential !== undefined && !UUID_RE.test(credential)) throw missing();
        const deleted = await tx
          .delete(passkeyTable)
          .where(
            and(
              eq(passkeyTable.userId, user.id),
              credential !== undefined ? eq(passkeyTable.id, credential) : undefined,
            ),
          )
          .returning({ id: passkeyTable.id });
        if (credential !== undefined && !deleted.length) throw missing();
        const removed = revocation(await revokeUserCredentials(tx, user.id));
        Object.assign(draft.detail, { passkeysDeleted: deleted.length, ...removed });
        return {
          user,
          removed,
          passkeysDeleted: deleted.length,
          password: await hasPassword(tx, user.id),
        };
      });
      return {
        data: { user: presentUser(done.user), passkeysDeleted: done.passkeysDeleted, ...done.removed },
        text: [
          `passkeys deleted for ${done.user.username}: ${done.passkeysDeleted}`,
          ...revocationLines(done.removed),
        ],
        warnings: [
          ...(config.authLocalSignIn
            ? []
            : ["AUTH_LOCAL_SIGNIN is false: local sign-in is off, the user may be unable to sign in"]),
          ...(done.password
            ? []
            : ["this user has no password; set one with `olliefms user password set` so they can sign in"]),
        ],
      };
    };
  },
};

const sessionsRevoke: Command = {
  name: "user sessions revoke",
  synopsis: "<user>",
  summary: "Sign a user out everywhere: every session and refresh token.",
  args: [1, 1],
  prepare(input) {
    const ref = userRef(input);
    return async ({ db }) => {
      const draft = userDraft(ref);
      const done = await audited(db, "user sessions revoke", draft, async (tx) => {
        const user = await lockUser(tx, ref, draft);
        const removed = revocation(await revokeUserCredentials(tx, user.id));
        Object.assign(draft.detail, removed);
        return { user, removed };
      });
      return {
        data: { user: presentUser(done.user), ...done.removed },
        text: [`signed ${done.user.username} out`, ...revocationLines(done.removed)],
      };
    };
  },
};

// The break-glass for the sign-in limiter: every row the user's username and
// email are counted in, on every client network, and their ceilings.
const unlock: Command = {
  name: "user unlock",
  synopsis: "<user>",
  summary: "Clear a user's sign-in limiter rows on every network, so they may try again at once.",
  args: [1, 1],
  prepare(input) {
    const ref = userRef(input);
    return async ({ db }) => {
      const draft = userDraft(ref);
      const done = await audited(db, "user unlock", draft, async (tx) => {
        const user = await lockUser(tx, ref, draft);
        let cleared = 0;
        if (user.username) cleared += await clearIdentifier(tx, signInFailureKey("username", user.username));
        if (user.email && !isReservedEmail(user.email)) {
          cleared += await clearIdentifier(tx, signInFailureKey("email", user.email.toLowerCase()));
        }
        draft.detail.rowsCleared = cleared;
        return { user, cleared };
      });
      return {
        data: { user: presentUser(done.user), rowsCleared: done.cleared },
        text: [`cleared ${done.cleared} sign-in limiter row(s) for ${done.user.username}`],
      };
    };
  },
};

export const userCommands: readonly Command[] = [
  add,
  listUsers,
  show,
  disable,
  enable,
  roleSet,
  roleAdd,
  roleRemove,
  scopeGrant,
  scopeRevoke,
  scopeList,
  passwordSet,
  passkeyList,
  passkeyReset,
  sessionsRevoke,
  unlock,
];
