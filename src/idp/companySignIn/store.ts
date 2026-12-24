import { and, eq, ne, sql } from "drizzle-orm";
import { type AuditDraft, recordAudit } from "../../cli/audit.js";
import { refused } from "../../cli/errors.js";
import {
  builtinPrincipalOf,
  revokeUserCredentials,
  type SecretBox,
  secretBox,
} from "../../core/auth/public.js";
import type { Db, Tx } from "../../db/client.js";
import { account as accountTable, passkey as passkeyTable, user as userTable } from "../../db/schema/auth.js";
import { companyIdentity, companySignIn } from "../../db/schema/companySignIn.js";
import { principal as principalTable } from "../../db/schema/index.js";
import { uuidv7 } from "../../ids.js";
import { accountActive } from "../account.js";
import { forgetApps } from "./apps.js";
import { type Client, ProviderProblem } from "./oidc.js";
import { administers, companySignInOwed } from "./rule.js";

// A company's own sign-in server as it is stored: one row, its client secret
// sealed with MODULES_SECRET_KEY and bound to the company, the issuer and the
// client, and who of its people is which account here.

export type CompanySignIn = typeof companySignIn.$inferSelect;
type Store = Pick<Db | Tx, "select">;

export const NAME_MAX = 40;
export const RECHECK_DAYS = { min: 1, max: 90, default: 7 } as const;

const BOX_NAME = "core.company-sign-in";
const fieldOf = (of: { tenantId: string; issuer: string; clientId: string }) =>
  JSON.stringify(["client_secret", of.tenantId, of.issuer, of.clientId]);

const boxOf = (key: Buffer | null): SecretBox => {
  if (!key) throw refused("secret-key-missing", "MODULES_SECRET_KEY is not set: no secret can be stored");
  return secretBox(key);
};

export async function getCompanySignIn(store: Store): Promise<CompanySignIn | null> {
  const [row] = await store.select().from(companySignIn);
  return row ?? null;
}

// The one people may use now.
export async function liveCompanySignIn(store: Store): Promise<CompanySignIn | null> {
  const row = await getCompanySignIn(store);
  return row?.enabled ? row : null;
}

export function clientOf(key: Buffer | null, row: CompanySignIn): Client {
  const { issuer, clientId, clientSecretSealed } = row;
  if (clientSecretSealed === null) return { issuer, clientId, clientSecret: null };
  if (!key) throw new ProviderProblem("MODULES_SECRET_KEY is not set: the client secret can't be read");
  let clientSecret: string;
  try {
    clientSecret = secretBox(key).open(BOX_NAME, fieldOf(row), clientSecretSealed);
  } catch {
    throw new ProviderProblem("the client secret can't be read with this MODULES_SECRET_KEY: enter it again");
  }
  return { issuer, clientId, clientSecret };
}

// The row, held until commit: whoever connects a person share-locks it, so
// nobody is connected through a provider that was just replaced.
export async function lockCompanySignIn(tx: Tx, strength: "update" | "share"): Promise<CompanySignIn | null> {
  const [row] = await tx.select().from(companySignIn).for(strength);
  return row ?? null;
}

export type CompanySignInInput = {
  name: string;
  // As the provider writes it.
  issuer: string;
  clientId: string;
  // undefined: the stored one, for the same issuer and client. null: none.
  clientSecret: string | null | undefined;
  enabled: boolean;
  required: boolean;
  matchEmail: boolean;
  recheckDays: number;
  // undefined: the stored one, for the same issuer and client. null: no list of apps is asked for.
  appsScope: string | null | undefined;
};

// Judged and written in the caller's transaction, which holds the owner lock.
export async function putCompanySignIn(
  tx: Tx,
  config: { key: Buffer | null; tenantId: string; localSignIn: boolean },
  input: CompanySignInInput,
  draft: AuditDraft,
): Promise<CompanySignIn> {
  const before = await lockCompanySignIn(tx, "update");
  const same = before !== null && before.issuer === input.issuer && before.clientId === input.clientId;
  if (input.required && !input.enabled) {
    throw refused("company-sign-in-off", "it cannot be required while it is off");
  }
  if (input.required && !before?.required) {
    // Nobody is held to a way in that has not let anyone in yet.
    if (!same || before.provenAt === null) {
      throw refused(
        "company-sign-in-unproven",
        "sign in through it once before it is required, so that it is known to work",
      );
    }
    await assertWayBack(tx, config.localSignIn);
  }
  if (input.required && !same) {
    throw refused("company-sign-in-unproven", "it is another provider or client: turn required off first");
  }
  let sealed: string | null;
  if (input.clientSecret === undefined) {
    // One provider's secret is never sent to another.
    if (!same && before?.clientSecretSealed) {
      throw refused(
        "client-secret-needed",
        "the stored secret is for another issuer or client: give it again, or null for none",
      );
    }
    sealed = before?.clientSecretSealed ?? null;
  } else {
    sealed =
      input.clientSecret === null
        ? null
        : boxOf(config.key).seal(
            BOX_NAME,
            fieldOf({ ...input, tenantId: config.tenantId }),
            input.clientSecret,
          );
  }
  if (before?.required && (!input.required || input.recheckDays > before.recheckDays)) {
    draft.detail.signedOut = await signOutOwed(tx);
  }
  // A subject means nothing at another issuer, and at some providers nothing to
  // another client.
  const disconnected = before && !same ? await disconnectEveryone(tx) : 0;
  // One provider's scope may be a mistake at another, and stop people there.
  const appsScope = input.appsScope === undefined ? (same ? before.appsScope : null) : input.appsScope;
  if (!same || appsScope === null) await forgetApps(tx);
  const values = {
    name: input.name,
    issuer: input.issuer,
    clientId: input.clientId,
    clientSecretSealed: sealed,
    enabled: input.enabled,
    required: input.required,
    matchEmail: input.matchEmail,
    recheckDays: input.recheckDays,
    appsScope,
    configId: same ? before.configId : uuidv7(),
    provenAt: same ? before.provenAt : null,
    updatedAt: new Date(),
  };
  const [row] = await tx
    .insert(companySignIn)
    .values(values)
    .onConflictDoUpdate({ target: companySignIn.tenantId, set: values })
    .returning();
  if (!row) throw new Error("the sign-in server was not stored");
  Object.assign(draft.detail, { secretChanged: input.clientSecret !== undefined, disconnected });
  return row;
}

// Some active administrator has a password or a passkey of their own.
async function assertWayBack(tx: Tx, localSignIn: boolean) {
  const own = await tx
    .selectDistinct({ id: userTable.id })
    .from(userTable)
    .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
    .leftJoin(passkeyTable, eq(passkeyTable.userId, userTable.id))
    .leftJoin(
      accountTable,
      and(eq(accountTable.userId, userTable.id), eq(accountTable.providerId, "credential")),
    )
    .where(
      and(
        accountActive,
        localSignIn
          ? sql`(${passkeyTable.id} is not null or ${accountTable.password} is not null)`
          : sql`${passkeyTable.id} is not null`,
      ),
    );
  for (const { id } of own) if (await administers(tx, id)) return;
  throw refused(
    "administrator-needs-own-sign-in",
    "no administrator has a password or passkey here to get back in with",
  );
}

// Before the rule is loosened: whoever it keeps out now is signed out for good,
// or the sign-ins of people who left would work again.
async function signOutOwed(tx: Tx): Promise<number> {
  const users = await tx.select({ id: userTable.id }).from(userTable).orderBy(userTable.id);
  let ended = 0;
  for (const { id } of users) {
    if (!(await companySignInOwed(tx, id))) continue;
    await revokeUserCredentials(tx, id);
    ended += 1;
  }
  return ended;
}

async function disconnectEveryone(tx: Tx): Promise<number> {
  return (await tx.delete(companyIdentity).returning({ id: companyIdentity.id })).length;
}

export async function removeCompanySignIn(tx: Tx, draft: AuditDraft): Promise<boolean> {
  const row = await lockCompanySignIn(tx, "update");
  if (!row) return false;
  const signedOut = await signOutOwed(tx);
  const disconnected = await disconnectEveryone(tx);
  await forgetApps(tx);
  await tx.delete(companySignIn);
  Object.assign(draft.detail, { issuer: row.issuer, disconnected, signedOut });
  return true;
}

// The host's way out: neither offered nor required. Who is who is kept.
export async function turnOffCompanySignIn(tx: Tx, draft: AuditDraft): Promise<boolean> {
  const row = await lockCompanySignIn(tx, "update");
  const changed = row?.enabled === true;
  if (changed) {
    draft.detail.signedOut = await signOutOwed(tx);
    await tx.update(companySignIn).set({ enabled: false, required: false, updatedAt: new Date() });
  }
  Object.assign(draft.detail, { issuer: row?.issuer, changed });
  return changed;
}

export async function identityOf(store: Store, userId: string) {
  const [row] = await store
    .select({
      issuer: companyIdentity.issuer,
      linkedBy: companyIdentity.linkedBy,
      linkedAt: companyIdentity.linkedAt,
      lastSignInAt: companyIdentity.lastSignInAt,
    })
    .from(companyIdentity)
    .where(eq(companyIdentity.userId, userId));
  return row ?? null;
}

// The caller holds the owner lock. Refused for an administrator when nobody who
// administers would have a way in left: only a password or passkey connects one.
export async function disconnectUser(tx: Tx, userId: string, localSignIn: boolean) {
  if ((await identityOf(tx, userId)) && (await administers(tx, userId))) {
    await assertWayBack(tx, localSignIn);
  }
  const [row] = await tx
    .delete(companyIdentity)
    .where(eq(companyIdentity.userId, userId))
    .returning({ issuer: companyIdentity.issuer });
  return row ?? null;
}

// Connects a person to an account, on the server's own word. False: the account
// is connected to somebody else there, or the person to another account.
export async function connect(
  tx: Tx,
  link: { userId: string; issuer: string; subject: string; linkedBy: "email" | "sign-in"; now: Date },
): Promise<boolean> {
  const { now, ...who } = link;
  const [made] = await tx
    .insert(companyIdentity)
    .values({ ...who, linkedAt: now, lastSignInAt: now })
    .onConflictDoNothing()
    .returning({ id: companyIdentity.id });
  if (!made && !(link.linkedBy === "sign-in" && (await proved(tx, link)))) return false;
  await recordAudit(
    tx,
    "user company sign-in connect",
    { target: link.userId, detail: { userId: link.userId, linkedBy: link.linkedBy, issuer: link.issuer } },
    { result: "ok" },
    { osUser: "(server)", actorPrincipalId: null, actorClientId: null },
  );
  return true;
}

// The two were connected by an address, and the person has now signed in here too.
async function proved(tx: Tx, link: { userId: string; issuer: string; subject: string; now: Date }) {
  const rows = await tx
    .update(companyIdentity)
    .set({ linkedBy: "sign-in", linkedAt: link.now, lastSignInAt: link.now })
    .where(
      and(
        eq(companyIdentity.userId, link.userId),
        eq(companyIdentity.issuer, link.issuer),
        eq(companyIdentity.subject, link.subject),
      ),
    )
    .returning({ id: companyIdentity.id });
  return rows.length === 1;
}

export async function counts(db: Pick<Db | Tx, "select" | "$count">) {
  const connected = await db.$count(companyIdentity);
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(userTable)
    .where(
      and(
        ne(userTable.status, "disabled"),
        sql`not exists (select 1 from ${passkeyTable} where ${passkeyTable.userId} = ${userTable.id})`,
        sql`not exists (select 1 from ${accountTable} where ${accountTable.userId} = ${userTable.id}
          and ${accountTable.providerId} = 'credential' and ${accountTable.password} is not null)`,
      ),
    );
  return { connected, withoutOwnSignIn: row?.n ?? 0 };
}
