import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

// The SHA-256 of a file of any size.
export async function hashOf(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Uint8Array);
  return hash.digest("hex");
}
