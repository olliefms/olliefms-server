import { symmetricEncrypt } from "better-auth/crypto";
import { generateExportedKeyPair, resolveSigningKey } from "better-auth/plugins";
import { and, eq, gt, isNull, ne, or } from "drizzle-orm";
import type { Config, IdpConfig, IdpSigningAlgorithm } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import { jwks } from "../db/schema/idp.js";
import { type AuthServer, jwtPluginOptions, keyGraceSeconds, RSA_KEY_BITS } from "./authServer.js";

// The authorization server's signing keys (table jwks, written by better-auth's
// jwt plugin and by `olliefms idp key rotate`). A key is
//   signing:   expires_at is null or in the future; the newest such key signs;
//   published: expires_at has passed, but not by the grace period, so tokens it
//              signed still verify;
//   gone:      past that, it is no longer published or trusted.
// The row is kept. The private key is encrypted with AUTH_SECRET.

type KeyRow = typeof jwks.$inferSelect;

const isPublished = (row: KeyRow, now: number, graceSeconds: number) =>
  row.expiresAt === null || row.expiresAt.getTime() + graceSeconds * 1000 > now;

// The public half of each published key, as the JWKS document and the core's
// verifier see it. Never a private member: the stored public JWK holds none,
// and only the members a public key has are copied.
export function publicJwks(rows: readonly KeyRow[], now: number, graceSeconds: number) {
  const PUBLIC_MEMBERS = ["kty", "crv", "n", "e", "x", "y"] as const;
  return rows
    .filter((row) => isPublished(row, now, graceSeconds))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map((row) => {
      const stored = JSON.parse(row.publicKey) as Record<string, unknown>;
      const jwk: Record<string, unknown> = {};
      for (const member of PUBLIC_MEMBERS)
        if (typeof stored[member] === "string") jwk[member] = stored[member];
      if (row.crv && jwk.crv === undefined) jwk.crv = row.crv;
      return { ...jwk, kid: row.id, alg: row.alg, use: "sig" };
    });
}

export async function publishedKeys(db: Db, idp: IdpConfig, now = Date.now()) {
  return publicJwks(await db.select().from(jwks), now, keyGraceSeconds(idp));
}

// How long the key set endpoint serves from memory. A key made by a rotation
// in another process (`olliefms idp key rotate`) is published here within this
// long; one this process signs with is published at once (keySetCache).
export const KEY_SET_FRESH_MS = 5_000;

// The published key set, read at most once per KEY_SET_FRESH_MS however many
// requests ask, and never past the moment a retired key stops being published.
// noteSigned drops it when this process has signed with a key it does not hold,
// so a client given a token can always fetch the key that verifies it.
export function keySetCache(db: Db, idp: IdpConfig, clock: () => number = () => Date.now()) {
  type Entry = { keys: ReturnType<typeof publicJwks>; kids: Set<string>; until: number };
  let entry: Entry | null = null;
  let loading: Promise<Entry> | null = null;
  // Bumped by noteSigned, so a read already under way is not kept.
  let generation = 0;
  const graceSeconds = keyGraceSeconds(idp);
  const load = async (): Promise<Entry> => {
    const now = clock();
    const rows = await db.select().from(jwks);
    const keys = publicJwks(rows, now, graceSeconds);
    // The next moment a published key is no longer published.
    const ends = rows
      .filter((row) => isPublished(row, now, graceSeconds) && row.expiresAt !== null)
      .map((row) => (row.expiresAt as Date).getTime() + graceSeconds * 1000);
    return {
      keys,
      kids: new Set(keys.map((key) => key.kid)),
      until: Math.min(now + KEY_SET_FRESH_MS, ...ends),
    };
  };
  return {
    async get() {
      if (entry && clock() < entry.until) return entry.keys;
      if (!loading) {
        const started = generation;
        const pending: Promise<Entry> = load()
          .then((loaded) => {
            if (generation === started) entry = loaded;
            return loaded;
          })
          .finally(() => {
            if (loading === pending) loading = null;
          });
        loading = pending;
      }
      return (await loading).keys;
    },
    noteSigned(kid: string | undefined) {
      if (kid === undefined || (entry?.kids.has(kid) && !loading)) return;
      generation += 1;
      entry = null;
      loading = null;
    },
  };
}

async function context(auth: AuthServer) {
  return { context: await auth.$context };
}

// What a new key is encrypted with: AUTH_SECRET, as better-auth holds it.
// Resolved before a transaction opens, because resolving it the first time
// writes (the plugin seeds its resource) on another connection.
export type KeySecret = { secret: Awaited<AuthServer["$context"]>["secretConfig"] };

export async function keySecret(auth: AuthServer): Promise<KeySecret> {
  return { secret: (await auth.$context).secretConfig };
}

// A new key for IDP_SIGNING_ALG, stored the way the jwt plugin stores one, in
// the caller's transaction.
async function insertKey(tx: Tx, key: KeySecret, config: Config): Promise<KeyRow> {
  const options = jwtPluginOptions(config);
  const { publicWebKey, privateWebKey, alg } = await generateExportedKeyPair(options);
  const privateKey = JSON.stringify(
    await symmetricEncrypt({ key: key.secret, data: JSON.stringify(privateWebKey) }),
  );
  const crv = typeof publicWebKey.crv === "string" ? publicWebKey.crv : null;
  const [row] = await tx
    .insert(jwks)
    .values({
      publicKey: JSON.stringify(publicWebKey),
      privateKey,
      alg,
      crv,
      createdAt: new Date(),
    })
    .returning();
  if (!row) throw new Error("the new signing key is missing");
  return row;
}

export type Rotation = { kid: string; alg: IdpSigningAlgorithm; retired: string[] };

// A new signing key, and every other key that could still sign retired now. A
// retired key stays published for the grace period, so tokens it signed keep
// verifying until they expire. Runs in the caller's transaction.
export async function rotateSigningKey(tx: Tx, key: KeySecret, config: Config): Promise<Rotation> {
  const created = await insertKey(tx, key, config);
  const now = new Date();
  const retired = await tx
    .update(jwks)
    .set({ expiresAt: now })
    .where(and(ne(jwks.id, created.id), or(isNull(jwks.expiresAt), gt(jwks.expiresAt, now))))
    .returning({ id: jwks.id });
  return {
    kid: created.id,
    alg: created.alg as IdpSigningAlgorithm,
    retired: retired.map((row) => row.id),
  };
}

export class SigningKeyProblem extends Error {}

// At boot: the key the server will sign with, made on first boot. Boot fails
// when it cannot sign as configured: the current key has another algorithm than
// IDP_SIGNING_ALG (the plugin would keep signing with it), or AUTH_SECRET no
// longer decrypts it. Either way `olliefms idp key rotate` makes a usable key.
export async function checkSigningKey(auth: AuthServer, config: Config): Promise<{ kid: string }> {
  const idp = config.idp;
  if (!idp) throw new Error("the authorization server needs built-in mode");
  let key: { alg: string; kid: string } | null;
  try {
    // It reads only ctx.context (the adapter and the secret), as the plugin
    // does when it signs outside a request.
    const ctx = (await context(auth)) as unknown as Parameters<typeof resolveSigningKey>[0];
    key = await resolveSigningKey(ctx, jwtPluginOptions(config));
  } catch {
    throw new SigningKeyProblem(
      "the built-in identity provider's signing key cannot be used: AUTH_SECRET does not decrypt it " +
        "(was it changed?). Run `olliefms idp key rotate` to make a new key",
    );
  }
  if (!key) throw new SigningKeyProblem("the built-in identity provider has no signing key");
  if (key.alg !== idp.signingAlg) {
    throw new SigningKeyProblem(
      `IDP_SIGNING_ALG is ${idp.signingAlg} but the built-in identity provider's signing key is ` +
        `${key.alg}. Run \`olliefms idp key rotate\` to make a ${idp.signingAlg} key`,
    );
  }
  return { kid: key.kid };
}

// What to tell the operator about a signing key that works and should still be
// replaced, or null. Read from its public half.
export function signingKeyAdvice(publicKey: string): string | null {
  const jwk = JSON.parse(publicKey) as { kty?: unknown; n?: unknown };
  const guide = "docs/operations/encryption.md";
  if (jwk.kty !== "RSA") {
    return (
      "sign-in tokens are signed with a P-256 key (IDP_SIGNING_ALG=ES256), which the NSA advises to move off. " +
      `Set IDP_SIGNING_ALG=RS256 and run \`olliefms idp key rotate\`: ${guide}`
    );
  }
  const bits = typeof jwk.n === "string" ? Buffer.from(jwk.n, "base64url").length * 8 : 0;
  if (bits >= RSA_KEY_BITS) return null;
  return (
    `sign-in tokens are signed with a ${bits}-bit RSA key; new keys have ${RSA_KEY_BITS}. ` +
    `Run \`olliefms idp key rotate\` when it suits you, nobody is signed out: ${guide}`
  );
}

// The same for the key with this id.
export async function adviceForKey(db: Db, kid: string): Promise<string | null> {
  const [row] = await db.select({ publicKey: jwks.publicKey }).from(jwks).where(eq(jwks.id, kid));
  return row ? signingKeyAdvice(row.publicKey) : null;
}
