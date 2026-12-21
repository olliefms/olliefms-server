import { randomBytes } from "node:crypto";

// Path ids pass uuid() in any spelling. Postgres compares uuid as the same value,
// but a text reference and a JS equality check need the lowercase form.
export function canonicalUserId(id: string): string {
  return id.toLowerCase();
}

// The hyphenated form of a uuid, in either case. What a uuid column accepts
// without a database error.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Monotonic within this process (RFC 9562, method 1): ids made in the same
// millisecond take a counter in rand_a, so rows inserted one after another in
// one transaction sort in the order they were made.
let lastMs = -1;
let seq = 0;

export function uuidv7(now = Date.now()): string {
  const b = randomBytes(16);
  let ms = now;
  let counter = b.readUInt16BE(6) & 0x07ff;
  if (now <= lastMs && lastMs - now < 1000) {
    ms = lastMs;
    counter = seq + 1;
    if (counter > 0x0fff) {
      ms = lastMs + 1;
      counter = b.readUInt16BE(6) & 0x07ff;
    }
  }
  if (ms >= lastMs) {
    lastMs = ms;
    seq = counter;
  }
  b.writeUIntBE(ms, 0, 6);
  b.writeUInt16BE(0x7000 | counter, 6);
  b.writeUInt8((b.readUInt8(8) & 0x3f) | 0x80, 8);
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
