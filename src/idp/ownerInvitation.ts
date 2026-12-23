import { arrayContains, eq, sql } from "drizzle-orm";
import { refused } from "../cli/errors.js";
import type { Config } from "../config.js";
import type { BuiltinAccounts } from "../core/auth/public.js";
import type { Tx } from "../db/client.js";
import { accountLink, user as userTable } from "../db/schema/auth.js";
import { addAccount } from "./accountOps.js";
import { emailTaken, findUser } from "./cli/accounts.js";
import { assertUsableEmail } from "./cli/args.js";
import { issueLink } from "./links.js";
import { lockOwners, OWNER_ROLE } from "./ownerProtection.js";

// A company's first owner, from outside its server (POST
// /v1/instance/tenants/{slug}/owner-invitation, src/tenancy/routes.ts): the
// account, with no password, and a one-time link for its person to set one, or
// to register a passkey where password sign-in is off.
//
// Until the person has used a link, the same username may be invited again: the
// new link ends the one before, and the name and address given replace the
// account's, so a lost email or a mistyped address is put right. Once anyone in the
// company has had a password or a passkey it is refused for good, even if that
// is removed later: whoever runs the server has no way into a company's account
// through here.
export const inviteOwner = async (
  tx: Tx,
  config: Config,
  input: Parameters<BuiltinAccounts["inviteOwner"]>[1],
): ReturnType<BuiltinAccounts["inviteOwner"]> => {
  await lockOwners(tx);
  const owners = await tx
    .select({ id: userTable.id, username: userTable.username })
    .from(userTable)
    .where(arrayContains(userTable.roles, [OWNER_ROLE]))
    .limit(2);
  const [only] = owners;
  if ((only && (owners.length > 1 || only.username !== input.username)) || (await isSetUp(tx))) {
    throw refused("owner-exists", "this company already has an owner");
  }
  const email = input.email?.toLowerCase();
  if (only) {
    assertUsableEmail(email);
    // Locked before it is judged again: a link being used right now holds the row.
    const user = await findUser(tx, only.id, { lock: true });
    if (!user || (await isSetUp(tx))) {
      throw refused("owner-exists", "this company already has an owner");
    }
    if (email !== undefined) {
      const [other] = await tx
        .select({ id: userTable.id })
        .from(userTable)
        .where(sql`lower(${userTable.email}) = ${email} and ${userTable.id} <> ${only.id}`)
        .limit(1);
      if (other) throw emailTaken();
    }
    const change = {
      ...(input.displayName !== undefined ? { name: input.displayName } : {}),
      ...(email !== undefined && email !== user.email ? { email, emailVerified: false } : {}),
    };
    if (Object.keys(change).length) await tx.update(userTable).set(change).where(eq(userTable.id, only.id));
    return { userId: only.id, created: false, link: await linkFor(tx, config, user, input.ttlSeconds) };
  }
  const user = await addAccount(
    tx,
    config,
    {
      username: input.username,
      roles: [OWNER_ROLE],
      extraScopes: [],
      allowPrivileged: false,
      emailVerified: false,
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      ...(email !== undefined ? { email } : {}),
    },
    { target: null, detail: {} },
  );
  return { userId: user.id, created: true, link: await linkFor(tx, config, user, input.ttlSeconds) };
};

const linkFor = async (
  tx: Tx,
  config: Config,
  user: Parameters<typeof issueLink>[2]["user"],
  ttlSeconds: number,
) => {
  // issueLink replaces a link of the same purpose only, and AUTH_LOCAL_SIGNIN
  // may have changed since the one before.
  await tx.delete(accountLink).where(eq(accountLink.userId, user.id));
  return issueLink(tx, config, {
    user,
    purpose: config.authLocalSignIn ? "password-reset" : "passkey-enrol",
    ttlSeconds,
    // The caller's principal is the default tenant's, unknown in this one.
    createdBy: null,
  });
};

// Whether anyone in this tenant ever had a way to sign in. Not whether they have
// one now: a passkey that was removed must not hand a company in use to the operator.
async function isSetUp(tx: Tx): Promise<boolean> {
  const [person] = await tx
    .select({ id: userTable.id })
    .from(userTable)
    .where(sql`${userTable}.set_up_at is not null`)
    .limit(1);
  return person !== undefined;
}
