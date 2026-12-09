import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Standard Webhooks signing (decision N10, https://www.standardwebhooks.com):
// webhook-id, webhook-timestamp (seconds) and webhook-signature, which is
// "v1," and the base64 HMAC-SHA256 of "<id>.<timestamp>.<body>" keyed with the
// secret's bytes. Several signatures are separated by spaces, as while a
// rotated secret still signs.

const PREFIX = "whsec_";

export const newSecret = () => PREFIX + randomBytes(24).toString("base64");

const keyOf = (secret: string) =>
  Buffer.from(secret.startsWith(PREFIX) ? secret.slice(PREFIX.length) : secret, "base64");

export function sign(secret: string, id: string, timestamp: number, body: string): string {
  return `v1,${createHmac("sha256", keyOf(secret)).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

export function signatureHeader(secrets: readonly string[], id: string, timestamp: number, body: string) {
  return secrets.map((s) => sign(s, id, timestamp, body)).join(" ");
}

// What a receiver does, for tests and docs: any v1 signature that matches.
export function verify(secret: string, id: string, timestamp: number, body: string, header: string): boolean {
  const want = Buffer.from(sign(secret, id, timestamp, body));
  return header.split(" ").some((s) => {
    const got = Buffer.from(s);
    return got.length === want.length && timingSafeEqual(got, want);
  });
}
