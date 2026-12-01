import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../../db/client.js";
import { adminAudit, type PrincipalKind, principal } from "../../db/schema/index.js";
import {
  BUILTIN_ISSUER,
  findPrincipalBySubject,
  type PrincipalRecord,
  UNLINKED_ISSUER,
} from "./directory.js";
import { isReservedEmail } from "./email.js";
import type { TokenProfile, VerifiedToken } from "./issuer.js";
import type { ProvisioningConfig } from "./provisioningConfig.js";
import type { UserinfoProfile, UserinfoResult, UserinfoSource } from "./userinfo.js";

// What happens to a verified token whose (issuer, sub) has no principal. The
// caller has verified the token in full and restricted its scopes to the
// catalog, and applies the status check to whatever row comes back. Nothing
// here reads a role or grants a scope: a principal is who someone is, and the
// token says what they may do.

// The issuer of a device principal, and (src/core/auth/directory.ts) of a
// principal unlinked by the CLI or retired with its service account. Neither
// is a URL, so no token's iss equals one.
export const DEVICE_ISSUER = "device";
export { UNLINKED_ISSUER };
// Stored issuers that are not an issuer: never accepted as an argument, never
// matched by a token, never a link target.
export const SENTINEL_ISSUERS = [BUILTIN_ISSUER, DEVICE_ISSUER, UNLINKED_ISSUER] as const;

// A principal is orphaned when its issuer is none of these (stored forms): the
// issuer a token or account must have to match it now, builtin when no issuer is
// configured, and device. Unlinked ones are therefore orphaned.
export const matchableIssuers = (configured: string | null): string[] => [
  configured ?? BUILTIN_ISSUER,
  DEVICE_ISSUER,
];

// Bootstrap holds it exclusively while it counts and inserts. Every other path
// that creates or links a principal while an issuer is trusted holds it
// shared, so bootstrap never sees zero principals while one is being written.
export const BOOTSTRAP_LOCK = 0x6f6c6c6962;

export async function lockBootstrapShared(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(${BOOTSTRAP_LOCK}::bigint)`);
}

const PEOPLE: PrincipalKind[] = ["user", "service"];

// Whether any user or service principal exists, whatever its issuer or status.
// Device principals do not count.
export async function anyPersonOrService(store: Db | Tx): Promise<boolean> {
  const rows = await store
    .select({ id: principal.id })
    .from(principal)
    .where(inArray(principal.kind, PEOPLE))
    .limit(1);
  return rows.length > 0;
}

export const MAX_EMAIL_LENGTH = 254;
const MAX_DISPLAY_LENGTH = 200;
const CONTROL = /[\p{Cc}‪-‮⁦-⁩]/u;

// A-Z to a-z and nothing else. Unicode case mapping is not used: it folds
// distinct characters together (the Kelvin sign K lowercases to k), which would
// let an address someone else verified match a principal's.
const asciiLower = (text: string) => text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
const ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz";
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

// An address to store: a string, trimmed and lowercased whole (ASCII letters),
// with one @ between a non-empty local part and domain, no space or control
// character, not over-long, and not in the reserved .invalid domain. No
// provider-specific folding (dots, plus tags). Anything else is null.
export function normaliseEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = asciiLower(value.trim());
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) return null;
  if (/\s/.test(email) || CONTROL.test(email)) return null;
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@") || at === email.length - 1) return null;
  if (isReservedEmail(email)) return null;
  return email;
}

// A display field as stored: a trimmed string of printable characters, or null.
export function displayField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_DISPLAY_LENGTH || CONTROL.test(text)) return null;
  return text;
}

type Profile = { email: unknown; emailVerified: unknown; preferredUsername: unknown; name: unknown };

// A verified address to link by, from one source: email_verified === true,
// exactly (a string "true" is not true), and an address of printable ASCII
// only, so no two different addresses compare equal.
function verifiedEmail(profile: Profile | undefined): string | null {
  if (profile?.emailVerified !== true) return null;
  const email = normaliseEmail(profile.email);
  return email !== null && PRINTABLE_ASCII.test(email) ? email : null;
}

type Display = { displayName: string; username: string | null; name: string | null };

const hasDisplay = (profile: Profile | undefined) =>
  !!profile && (displayField(profile.preferredUsername) !== null || displayField(profile.name) !== null);

// preferred_username, else name, else sub. The token's claims when it carries
// either, else userinfo's, else none.
export function displayOf(subject: string, token: TokenProfile, userinfo?: UserinfoProfile): Display {
  const source = hasDisplay(token) ? token : hasDisplay(userinfo) ? userinfo : undefined;
  const username = displayField(source?.preferredUsername);
  const name = displayField(source?.name);
  return { displayName: username ?? name ?? subject, username, name };
}

// The address stored on a new principal: the token's when it carries a usable
// one, with its own email_verified; else a verified address from userinfo.
function storedEmail(token: TokenProfile, userinfo?: UserinfoProfile) {
  const fromToken = normaliseEmail(token.email);
  if (fromToken !== null) return { email: fromToken, emailVerified: token.emailVerified === true };
  const fromUserinfo = verifiedEmail(userinfo);
  if (fromUserinfo !== null) return { email: fromUserinfo, emailVerified: true };
  return { email: null, emailVerified: false };
}

// Principals that may be linked to this address: a user with that verified
// address, whose issuer is neither the configured one nor a device or an
// unlinked marker. The built-in issuer is linkable, so moving from built-in
// accounts to a provider links them. email is normalised (normaliseEmail).
function linkableWhere(issuer: string, email: string) {
  return and(
    eq(principal.kind, "user"),
    eq(principal.emailVerified, true),
    // ASCII letters only, as normaliseEmail lowercases: never lower(), which
    // applies Unicode case mapping.
    sql`${principal.email} is not null and translate(${principal.email}, ${ASCII_UPPER}, ${ASCII_LOWER}) = ${email}`,
    notInArray(principal.issuer, [issuer, DEVICE_ISSUER, UNLINKED_ISSUER]),
  );
}

// At most a few: one is a link, more is a refusal.
export async function linkablePrincipals(
  db: Db | Tx,
  issuer: string,
  email: string,
): Promise<Array<{ id: string; issuer: string; subject: string }>> {
  return db
    .select({ id: principal.id, issuer: principal.issuer, subject: principal.subject })
    .from(principal)
    .where(linkableWhere(issuer, email))
    .orderBy(principal.id)
    .limit(AMBIGUOUS_LOG_LIMIT);
}

// What resolve would do for a verified token with no principal, without
// writing anything or calling userinfo (oidc verify's dry run).
export type ProvisionPreview =
  | "bootstrap"
  | "create"
  | "link"
  | "userinfo would be asked for a verified address"
  | "refused: principal_not_provisioned"
  | "refused: principal_ambiguous";

export async function previewProvisioning(
  db: Db,
  issuer: string,
  settings: ProvisioningConfig,
  token: VerifiedToken,
): Promise<{ outcome: ProvisionPreview; linkTo?: string }> {
  if (
    settings.bootstrapSubject !== null &&
    token.subject === settings.bootstrapSubject &&
    !(await anyPersonOrService(db))
  ) {
    return { outcome: "bootstrap" };
  }
  if (settings.mode === "off" || token.scopes.length === 0) {
    return { outcome: "refused: principal_not_provisioned" };
  }
  if (settings.mode === "create" || token.subject === token.clientId) return { outcome: "create" };
  const candidate = verifiedEmail(token.profile);
  if (candidate === null) {
    return {
      outcome: settings.userinfo === "off" ? "create" : "userinfo would be asked for a verified address",
    };
  }
  const matches = await linkablePrincipals(db, issuer, candidate);
  if (matches.length > 1) return { outcome: "refused: principal_ambiguous" };
  const [match] = matches;
  return match ? { outcome: "link", linkTo: match.id } : { outcome: "create" };
}

export type ProvisionOutcome =
  | { kind: "principal"; row: PrincipalRecord }
  // 403 principal_not_provisioned. Nothing was written.
  | { kind: "not_provisioned" }
  // 403 principal_ambiguous: more than one principal has the verified address.
  // Nothing was written.
  | { kind: "ambiguous" }
  // 503 dependency_unavailable: userinfo did not answer and linking needed it.
  | { kind: "unavailable" }
  // 403 principal_not_provisioned: linking needed userinfo and it answered 401
  // or 403. Nothing was written, so a better token can still link.
  | { kind: "userinfo_refused" };

export type ProvisionerOptions = {
  db: Db;
  // The configured issuer, exactly.
  issuer: string;
  settings: ProvisioningConfig;
  // Null when OIDC_USERINFO is off.
  userinfo: UserinfoSource | null;
  // Receives fixed messages with principal ids only. Never a token, a subject
  // or an address.
  log?: (message: string) => void;
};

// Each statement sees what committed before it, so a count read after the lock
// is current. Set here because the database default can differ.
const READ_COMMITTED = { isolationLevel: "read committed" } as const;

// A link or a create that lost a race starts over, at most this many times.
const MAX_ATTEMPTS = 4;
const AMBIGUOUS_LOG_LIMIT = 10;

const isUniqueViolation = (err: unknown) => {
  for (let at = err; at && typeof at === "object"; at = (at as { cause?: unknown }).cause) {
    if ((at as { code?: unknown }).code === "23505") return true;
  }
  return false;
};

// What a server-side link records in admin_audit. A subject holding an @ is
// recorded as [address], as the CLI records free text (A3).
const auditSubject = (subject: string) => (subject.includes("@") ? "[address]" : subject);

export class Provisioner {
  private readonly log: (message: string) => void;

  constructor(private readonly options: ProvisionerOptions) {
    this.log = options.log ?? ((message) => console.log(message));
  }

  // token is verified in full; accessToken is the bearer it came from, sent
  // only to the userinfo endpoint.
  async resolve(token: VerifiedToken, accessToken: string): Promise<ProvisionOutcome> {
    const { db, issuer, settings } = this.options;
    const machine = token.subject === token.clientId;
    // Asked at most once. Undefined until then.
    let answer: UserinfoResult | undefined;
    let userinfo: UserinfoProfile | undefined;
    const ask = async (source: UserinfoSource) => {
      if (answer) return answer;
      answer = await source.lookup(accessToken, token.subject);
      if (answer.kind === "profile") userinfo = answer.profile;
      return answer;
    };
    // Best effort, for display only. Never under off, never for a machine token
    // (client credentials have no person to describe), and a failure is ignored.
    const displayLookup = async () => {
      if (machine || hasDisplay(token.profile) || settings.mode === "off") return;
      if (this.options.userinfo) await ask(this.options.userinfo);
    };

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const mapped = await findPrincipalBySubject(db, issuer, token.subject);
      if (mapped) return { kind: "principal", row: mapped };

      // 1. Bootstrap, in every mode and with no scope needed.
      if (settings.bootstrapSubject !== null && token.subject === settings.bootstrapSubject) {
        if (await anyPersonOrService(db)) {
          // Perhaps this subject's own bootstrap, committed since the lookup above.
          const now = await findPrincipalBySubject(db, issuer, token.subject);
          if (now) return { kind: "principal", row: now };
        } else {
          await displayLookup();
          const row = await this.bootstrap(token, userinfo);
          if (row) return { kind: "principal", row };
        }
      }

      // 2. off.
      if (settings.mode === "off") return { kind: "not_provisioned" };
      // create and link both need a token that can do something here.
      if (token.scopes.length === 0) return { kind: "not_provisioned" };

      // 4. link-verified-email. A machine token is never linked.
      if (settings.mode === "link-verified-email" && !machine) {
        let candidate = verifiedEmail(token.profile);
        if (candidate === null && this.options.userinfo) {
          // Linking needs the answer, so an earlier display lookup that got
          // none, or was refused, counts too. Creating instead would give a
          // person who may have a principal here a second one.
          const { kind } = await ask(this.options.userinfo);
          if (kind === "unavailable") return { kind: "unavailable" };
          if (kind === "refused") return { kind: "userinfo_refused" };
        }
        candidate ??= verifiedEmail(userinfo);
        if (candidate !== null) {
          const matches = await this.linkable(candidate);
          if (matches.length > 1) {
            const ids = matches.slice(0, AMBIGUOUS_LOG_LIMIT).map((m) => m.id);
            this.log(`provisioning: a verified address matches more than one principal (${ids.join(", ")})`);
            return { kind: "ambiguous" };
          }
          const [match] = matches;
          if (match) {
            await displayLookup();
            const row = await this.link(match, candidate, token, userinfo);
            if (row) return { kind: "principal", row };
            // Lost a race: start over, from the lookup by (issuer, sub).
            continue;
          }
        }
      }

      // 3. create (and link with no match).
      await displayLookup();
      return { kind: "principal", row: await this.create(token, userinfo) };
    }
    throw new Error("provisioning did not settle");
  }

  private linkable(email: string) {
    return linkablePrincipals(this.options.db, this.options.issuer, email);
  }

  private linkableWhere(email: string) {
    return linkableWhere(this.options.issuer, email);
  }

  // Compare-and-set: only while the row still has the pair it was found with,
  // and is still linkable by this address. Null when it was not.
  private async link(
    match: { id: string; issuer: string; subject: string },
    email: string,
    token: VerifiedToken,
    userinfo: UserinfoProfile | undefined,
  ): Promise<PrincipalRecord | null> {
    const { db, issuer } = this.options;
    // A row's label is kept when neither the token nor userinfo offers one: the
    // bare sub is no better than what the row already shows.
    const display =
      hasDisplay(token.profile) || hasDisplay(userinfo)
        ? displayOf(token.subject, token.profile, userinfo)
        : {};
    try {
      return await db.transaction(async (tx) => {
        await lockBootstrapShared(tx);
        const [row] = await tx
          .update(principal)
          .set({ issuer, subject: token.subject, ...display, updatedAt: new Date() })
          .where(
            and(
              eq(principal.id, match.id),
              eq(principal.issuer, match.issuer),
              eq(principal.subject, match.subject),
              this.linkableWhere(email),
            ),
          )
          .returning();
        if (!row) return null;
        await tx.insert(adminAudit).values({
          command: "provisioning link",
          target: row.id,
          osUser: "(server)",
          result: "ok",
          detail: {
            principalId: row.id,
            fromIssuer: match.issuer,
            fromSubject: auditSubject(match.subject),
            toIssuer: issuer,
            toSubject: auditSubject(token.subject),
          },
        });
        this.log(`provisioning: linked principal ${row.id} to the configured issuer`);
        return row;
      }, READ_COMMITTED);
    } catch (err) {
      // Another principal took (issuer, sub) first.
      if (isUniqueViolation(err)) return null;
      throw err;
    }
  }

  private values(token: VerifiedToken, userinfo: UserinfoProfile | undefined) {
    const kind: PrincipalKind = token.subject === token.clientId ? "service" : "user";
    return {
      kind,
      issuer: this.options.issuer,
      subject: token.subject,
      status: "active" as const,
      ...displayOf(token.subject, token.profile, userinfo),
      ...storedEmail(token.profile, userinfo),
    };
  }

  // Insert if absent, then read back whatever holds (issuer, sub): this row,
  // or the one a concurrent request created or linked first.
  private async create(
    token: VerifiedToken,
    userinfo: UserinfoProfile | undefined,
  ): Promise<PrincipalRecord> {
    const { db, issuer } = this.options;
    return db.transaction(async (tx) => {
      await lockBootstrapShared(tx);
      const [inserted] = await tx
        .insert(principal)
        .values(this.values(token, userinfo))
        .onConflictDoNothing({ target: [principal.issuer, principal.subject] })
        .returning();
      if (inserted) {
        this.log(`provisioning: created principal ${inserted.id}`);
        return inserted;
      }
      const row = await findPrincipalBySubject(tx, issuer, token.subject);
      if (!row) throw new Error("the principal is missing after insert");
      return row;
    }, READ_COMMITTED);
  }

  // The first principal, while there is no user or service principal at all.
  // Null when there is one (the subject then goes through the mode).
  private async bootstrap(
    token: VerifiedToken,
    userinfo: UserinfoProfile | undefined,
  ): Promise<PrincipalRecord | null> {
    const { db, issuer } = this.options;
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${BOOTSTRAP_LOCK}::bigint)`);
      // A concurrent bootstrap of the same subject committed while this waited.
      const existing = await findPrincipalBySubject(tx, issuer, token.subject);
      if (existing) return existing;
      if (await anyPersonOrService(tx)) return null;
      const [row] = await tx.insert(principal).values(this.values(token, userinfo)).returning();
      if (!row) throw new Error("the bootstrap principal is missing");
      this.log(`provisioning: bootstrap subject created principal ${row.id}`);
      return row;
    }, READ_COMMITTED);
  }
}

// Logged at boot when OIDC_BOOTSTRAP_SUBJECT is set and can no longer apply.
export async function bootstrapIgnored(db: Db, settings: ProvisioningConfig | null): Promise<boolean> {
  return settings?.bootstrapSubject != null && (await anyPersonOrService(db));
}
