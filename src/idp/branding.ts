import { readFileSync, statSync } from "node:fs";
import type { IdpConfig } from "../config.js";

// The IdP pages' branding: IDP_INSTANCE_NAME, and the image IDP_LOGO_FILE names,
// read once at boot and served from /idp/assets/logo. The type is read from the
// file's own bytes, never from its name. A client's logo URI is never fetched
// or shown.

export const LOGO_MAX_BYTES = 256 * 1024;

export type Logo = { bytes: Uint8Array; contentType: "image/png" | "image/jpeg" | "image/webp" };

export function sniffImage(bytes: Uint8Array): Logo["contentType"] | null {
  const starts = (sig: number[], at = 0) => sig.every((b, i) => bytes[at + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

// Fails boot with a message that names the setting, never the file's contents.
export function loadLogo(idp: IdpConfig): Logo | null {
  if (!idp.logoFile) return null;
  let size: number;
  let bytes: Uint8Array;
  try {
    size = statSync(idp.logoFile).size;
    if (size > LOGO_MAX_BYTES) {
      throw new Error(`Invalid configuration: IDP_LOGO_FILE: must be at most ${LOGO_MAX_BYTES / 1024} KiB`);
    }
    bytes = readFileSync(idp.logoFile);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Invalid configuration")) throw err;
    throw new Error("Invalid configuration: IDP_LOGO_FILE: the file cannot be read");
  }
  if (bytes.length > LOGO_MAX_BYTES) {
    throw new Error(`Invalid configuration: IDP_LOGO_FILE: must be at most ${LOGO_MAX_BYTES / 1024} KiB`);
  }
  const contentType = sniffImage(bytes);
  if (!contentType) {
    throw new Error("Invalid configuration: IDP_LOGO_FILE: must be a PNG, JPEG or WebP image");
  }
  return { bytes, contentType };
}
