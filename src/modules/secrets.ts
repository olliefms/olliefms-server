import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// Secret module settings and connect credentials at rest: AES-256-GCM under
// MODULES_SECRET_KEY, bound to the module and the field (the additional data),
// so a ciphertext copied to another module or field does not decrypt. Stored
// as v1.<iv>.<tag>.<ciphertext>, base64url.

export type SecretBox = {
  seal(module: string, field: string, plain: string): string;
  open(module: string, field: string, sealed: string): string;
};

const VERSION = "v1";

export function secretBox(key: Buffer): SecretBox {
  if (key.length !== 32) throw new Error("MODULES_SECRET_KEY must be 32 bytes");
  const aad = (module: string, field: string) => Buffer.from(`olliefms-module:${module}:${field}`, "utf8");
  return {
    seal(module, field, plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad(module, field));
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return [VERSION, iv, cipher.getAuthTag(), body]
        .map((part) => (typeof part === "string" ? part : part.toString("base64url")))
        .join(".");
    },
    open(module, field, sealed) {
      const [version, iv, tag, body] = sealed.split(".");
      if (version !== VERSION || !iv || !tag || body === undefined) throw new Error("unreadable secret");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
      decipher.setAAD(aad(module, field));
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      try {
        return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString(
          "utf8",
        );
      } catch {
        // Never the value or the key: only that it did not open.
        throw new Error("a stored module secret does not decrypt with MODULES_SECRET_KEY");
      }
    },
  };
}
