import { and, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import { isRealEmail } from "../../core/auth/public.js";
import type { Db, Tx } from "../../db/client.js";
import { user as userTable } from "../../db/schema/auth.js";
import {
  type CompanyApp,
  companyIdentity,
  companySignIn,
  companySignInAttempt,
} from "../../db/schema/companySignIn.js";
import { findActiveAccount } from "../account.js";
import { idpNow } from "../idpClock.js";
import { hashSecret } from "../secrets.js";
import { newVerifier, type Person } from "./oidc.js";
import { administers } from "./rule.js";
import { type CompanySignIn, connect, lockCompanySignIn } from "./store.js";

// One sign-in's way to the company's provider and back (src/idp/pages.ts drives
// it, src/idp/signInPlugin.ts ends it). Every step takes the state, which only
// the provider's answer or our own page carries, and the browser's own value
// (the CSRF cookie, which no page can read or set), so an answer opened in
// another browser is good for nothing. Every step happens once.

export const ATTEMPT_SECONDS = 10 * 60;
const PRUNE_BATCH = 64;
const STATE_RE = /^[A-Za-z0-9_-]{43}$/;

export type Holder = { state: string; browser: string };

const table = companySignInAttempt;

const held = ({ state, browser }: Holder, stage: "sent" | "unknown" | "matched") =>
  and(
    eq(table.stateHash, hashSecret(state)),
    eq(table.browserHash, hashSecret(browser)),
    eq(table.stage, stage),
    gt(table.expiresAt, idpNow()),
  );

const usable = ({ state, browser }: Holder) => STATE_RE.test(state) && STATE_RE.test(browser);

export async function beginAttempt(
  db: Db,
  server: CompanySignIn,
  browser: string,
  oauthQuery: string,
  appsAsked: boolean,
) {
  const now = idpNow();
  const expired = db
    .select({ id: table.id })
    .from(table)
    .where(lt(table.expiresAt, now))
    .orderBy(table.expiresAt)
    .limit(PRUNE_BATCH);
  await db.delete(table).where(inArray(table.id, sql`(${expired})`));
  const [state, nonce, codeVerifier] = [newVerifier(), newVerifier(), newVerifier()];
  await db.insert(table).values({
    stateHash: hashSecret(state),
    browserHash: hashSecret(browser),
    configId: server.configId,
    stage: "sent",
    nonce,
    codeVerifier,
    oauthQuery,
    appsAsked,
    expiresAt: new Date(now.getTime() + ATTEMPT_SECONDS * 1000),
  });
  return { state, nonce, codeVerifier };
}

// The browser is back: its attempt, spent, whatever the answer turns out to be.
export async function spendAttempt(db: Db, holder: Holder) {
  if (!usable(holder)) return null;
  const [row] = await db.update(table).set({ stage: "spent" }).where(held(holder, "sent")).returning();
  return row ?? null;
}

// Who the person the provider vouched for is here. By the subject, for someone
// connected before. The first time, by an address the provider says it checked,
// when the company allows it and exactly one account has it that nobody is
// connected to. Never an administrator's: an address is not proof enough for
// those, so they sign in here once themselves, also when they became one after
// an address connected them.
export async function identify(
  db: Db,
  attempt: { id: string; configId: string },
  person: Person,
): Promise<"matched" | "unknown" | "stale"> {
  return db.transaction(
    async (tx) => {
      const server = await lockCompanySignIn(tx, "share");
      if (!server?.enabled || server.configId !== attempt.configId) return "stale";
      const { issuer } = server;
      const settle = async (userId: string | null) => {
        const stage = userId === null ? "unknown" : "matched";
        await tx
          .update(table)
          .set({ stage, userId, subject: person.subject, shownAs: person.shownAs, apps: person.apps })
          .where(eq(table.id, attempt.id));
        return stage;
      };
      const connected = async () => {
        const [row] = await tx
          .select({ userId: companyIdentity.userId, linkedBy: companyIdentity.linkedBy })
          .from(companyIdentity)
          .where(and(eq(companyIdentity.issuer, issuer), eq(companyIdentity.subject, person.subject)));
        return row;
      };
      const known = await connected();
      if (known) return settle((await provenEnough(tx, known)) ? known.userId : null);
      const email = person.verifiedEmail;
      if (!server.matchEmail || email === null || !isRealEmail(email)) return settle(null);
      const accounts = await tx
        .select({ id: userTable.id, connected: companyIdentity.id })
        .from(userTable)
        .leftJoin(companyIdentity, eq(companyIdentity.userId, userTable.id))
        .where(sql`lower(${userTable.email}) = ${email}`)
        .limit(2);
      const [one] = accounts;
      if (!one || accounts.length > 1 || one.connected !== null) return settle(null);
      // Held, so that nobody makes it an administrator's meanwhile.
      await tx.select({ id: userTable.id }).from(userTable).where(eq(userTable.id, one.id)).for("share");
      if ((await administers(tx, one.id)) || !(await findActiveAccount(tx, one.id))) return settle(null);
      const made = await connect(tx, {
        userId: one.id,
        issuer,
        subject: person.subject,
        linkedBy: "email",
        now: idpNow(),
      });
      // Or the same person's other window was first.
      return settle(made || (await connected())?.userId === one.id ? one.id : null);
    },
    { isolationLevel: "read committed" },
  );
}

// Connected by an address alone, an account stops being let in once it is an
// administrator's.
const provenEnough = async (tx: Tx, link: { userId: string; linkedBy: string }) =>
  link.linkedBy === "sign-in" || !(await administers(tx, link.userId));

// Whether the account is connected, asked once its session is there. An
// administrator who disconnects it locks the account and then ends its
// sessions, so either they end this one or the answer is no.
export const stillConnected = (db: Db, userId: string): Promise<boolean> =>
  db.transaction(
    async (tx) => {
      await tx.select({ id: userTable.id }).from(userTable).where(eq(userTable.id, userId)).for("share");
      const rows = await tx
        .select({ linkedBy: companyIdentity.linkedBy })
        .from(companyIdentity)
        .where(eq(companyIdentity.userId, userId));
      return rows[0] !== undefined && (await provenEnough(tx, { userId, linkedBy: rows[0].linkedBy }));
    },
    { isolationLevel: "read committed" },
  );

// What came with a person let in: the apps the provider listed, and from which
// provider and client.
export type Sent = { configId: string; apps: CompanyApp[] | null };

// The account a matched attempt lets in, once: null when there is none.
export async function enterMatched(db: Db, holder: Holder): Promise<(Sent & { userId: string }) | null> {
  if (!usable(holder)) return null;
  const entered = await db.transaction(
    async (tx) => {
      const server = await lockCompanySignIn(tx, "share");
      const [row] = await tx.delete(table).where(held(holder, "matched")).returning({
        userId: table.userId,
        configId: table.configId,
        subject: table.subject,
        apps: table.apps,
      });
      if (!row?.userId || !server?.enabled || server.configId !== row.configId) return null;
      if (!(await findActiveAccount(tx, row.userId))) return null;
      // Still connected: an administrator may have just ended it.
      const [seen] = await tx
        .update(companyIdentity)
        .set({ lastSignInAt: idpNow() })
        .where(
          and(
            eq(companyIdentity.userId, row.userId),
            eq(companyIdentity.issuer, server.issuer),
            eq(companyIdentity.subject, row.subject ?? ""),
          ),
        )
        .returning({ id: companyIdentity.id });
      return seen ? { userId: row.userId, configId: row.configId, apps: row.apps } : null;
    },
    { isolationLevel: "read committed" },
  );
  if (entered) await noteProven(db, entered.configId);
  return entered;
}

// For the connecting page: how the provider names the person.
export async function unknownPerson(db: Db, holder: Holder): Promise<{ shownAs: string } | null> {
  if (!usable(holder)) return null;
  const [row] = await db.select({ shownAs: table.shownAs }).from(table).where(held(holder, "unknown"));
  return row ? { shownAs: row.shownAs ?? "" } : null;
}

// The person just signed in here with their own password or passkey, so the two
// are the same. Null: it can't be done, and they are not signed in.
export async function connectUnknown(db: Db, holder: Holder, userId: string): Promise<Sent | null> {
  if (!usable(holder)) return null;
  const sent = await db.transaction(
    async (tx) => {
      const server = await lockCompanySignIn(tx, "share");
      const [row] = await tx
        .select({ id: table.id, configId: table.configId, subject: table.subject, apps: table.apps })
        .from(table)
        .where(held(holder, "unknown"))
        .for("update");
      if (!row?.subject || !server?.enabled || server.configId !== row.configId) return null;
      const { issuer } = server;
      const made = await connect(tx, {
        userId,
        issuer,
        subject: row.subject,
        linkedBy: "sign-in",
        now: idpNow(),
      });
      // Kept when it failed: the person may have meant another account.
      if (made) await tx.delete(table).where(eq(table.id, row.id));
      return made ? { configId: row.configId, apps: row.apps } : null;
    },
    { isolationLevel: "read committed" },
  );
  if (sent) await noteProven(db, sent.configId);
  return sent;
}

// Someone got in through it, so it works: it may be required from now on.
async function noteProven(db: Db, configId: string): Promise<void> {
  await db
    .update(companySignIn)
    .set({ provenAt: sql`now()` })
    .where(and(eq(companySignIn.configId, configId), isNull(companySignIn.provenAt)));
}
