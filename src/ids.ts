import { randomBytes } from "node:crypto";

// Path ids pass uuid() in any spelling. Postgres compares uuid as the same value,
// but a text reference and a JS equality check need the lowercase form.
export function canonicalUserId(id: string): string {
  return id.toLowerCase();
}

export function uuidv7(now = Date.now()): string {
  const b = randomBytes(16);
  b.writeUIntBE(now, 0, 6);
  b.writeUInt8((b.readUInt8(6) & 0x0f) | 0x70, 6);
  b.writeUInt8((b.readUInt8(8) & 0x3f) | 0x80, 8);
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
