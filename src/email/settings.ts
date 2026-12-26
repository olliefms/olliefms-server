import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { getTenantSetting, setTenantSetting, tenantSetting } from "../db/schema/index.js";
import { type SecretBox, secretBox } from "../modules/secrets.js";
import { requireTenantId } from "../tenancy/context.js";

// A tenant's own SMTP server (decision B2): stored in tenant_setting under
// `email.smtp`, the password sealed with MODULES_SECRET_KEY and bound to the
// tenant, never returned, logged or audited. Without one the tenant sends
// through the server's default. Written only here.

export const EMAIL_SMTP_KEY = "email.smtp";

export type TenantSmtpStored = {
  host: string;
  port: number;
  tls: "starttls" | "implicit";
  user: string | null;
  // v1.<iv>.<tag>.<ciphertext> (src/modules/secrets.ts); null: no password.
  passwordSealed: string | null;
  fromAddress: string;
  // When it was set, for the admin view.
  updatedAt: string;
};

export type TenantSmtpInput = {
  host: string;
  port: number;
  tls: "starttls" | "implicit";
  user: string | null;
  // undefined: keep the stored password, for the same host and user only; null: clear it.
  password?: string | null | undefined;
  fromAddress: string;
};

const BOX_NAME = "core.email";
const fieldOf = () => `smtp_password:${requireTenantId()}`;

export class EmailKeyMissing extends Error {}
// The stored password belongs to another host or user, and none was given.
export class SmtpPasswordNeeded extends Error {}

export function emailBox(key: Buffer | null): SecretBox {
  if (!key) throw new EmailKeyMissing("MODULES_SECRET_KEY is not set");
  return secretBox(key);
}

export async function getTenantSmtp(db: Pick<Db, "select">): Promise<TenantSmtpStored | null> {
  return getTenantSetting<TenantSmtpStored>(db, EMAIL_SMTP_KEY);
}

export async function putTenantSmtp(
  db: Pick<Db, "select" | "insert" | "delete">,
  key: Buffer | null,
  input: TenantSmtpInput,
  now = new Date(),
): Promise<TenantSmtpStored> {
  const before = await getTenantSmtp(db);
  let passwordSealed: string | null;
  if (input.password === undefined) {
    passwordSealed = before?.passwordSealed ?? null;
    // One mail service's password never goes to another's server, nor out
    // under another sign-in name.
    if (passwordSealed !== null && (before?.host !== input.host || before.user !== input.user))
      throw new SmtpPasswordNeeded();
  } else if (input.password === null) passwordSealed = null;
  else passwordSealed = emailBox(key).seal(BOX_NAME, fieldOf(), input.password);
  const value: TenantSmtpStored = {
    host: input.host,
    port: input.port,
    tls: input.tls,
    user: input.user,
    passwordSealed,
    fromAddress: input.fromAddress,
    updatedAt: now.toISOString(),
  };
  await setTenantSetting(db, EMAIL_SMTP_KEY, value);
  return value;
}

export async function clearTenantSmtp(db: Pick<Db, "delete">): Promise<boolean> {
  const gone = await db
    .delete(tenantSetting)
    .where(and(eq(tenantSetting.key, EMAIL_SMTP_KEY)))
    .returning({ key: tenantSetting.key });
  return gone.length > 0;
}

export function openTenantPassword(key: Buffer | null, stored: TenantSmtpStored): string | null {
  if (stored.passwordSealed === null) return null;
  return emailBox(key).open(BOX_NAME, fieldOf(), stored.passwordSealed);
}

// What the admin API shows: never the password, only whether one is held.
export function presentTenantSmtp(s: TenantSmtpStored) {
  return {
    host: s.host,
    port: s.port,
    tls: s.tls,
    user: s.user,
    hasPassword: s.passwordSealed !== null,
    fromAddress: s.fromAddress,
    updatedAt: s.updatedAt,
  };
}
