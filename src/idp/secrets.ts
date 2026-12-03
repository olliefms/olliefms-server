import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// The authorization server's stored secrets: client secrets, and the
// authorization codes and refresh tokens it hands out. Each is 256 random bits
// shown once, so a SHA-256 digest is what is stored and looked up; a slow hash
// would add nothing against guessing. The plugin (src/idp/authServer.ts), the
// client commands and the token endpoint's checks all hash through here, so
// they always agree on the stored form.

// The stored form of a secret or token: SHA-256, base64url, no padding.
export function hashSecret(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

export function secretMatches(value: string, stored: string): boolean {
  const a = Buffer.from(hashSecret(value));
  const b = Buffer.from(stored);
  return a.length === b.length && timingSafeEqual(a, b);
}

// A new client secret: 256 bits, base64url. Shown once, never stored.
export const newClientSecret = (): string => randomBytes(32).toString("base64url");

// A new client id: 128 bits, base64url. Not a secret. Never one that starts
// with "-", which the CLI would read as an option.
export function newClientId(): string {
  for (;;) {
    const id = randomBytes(16).toString("base64url");
    if (!id.startsWith("-")) return id;
  }
}
