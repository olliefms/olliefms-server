import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type BlobStore, sha256Of } from "../documents/blobStore.js";
import { sniffMediaType } from "../documents/sniff.js";
import type { PlanOptions } from "./plan.js";
import { str, type V2Export } from "./read.js";

// v2 kept a file at <folder>/ab/cd/<sha256>, as v3 does. Each is read whole
// and checked against its hash, in a trial run too. With a store, the good
// ones are kept there: before any database transaction, as an upload does, so
// no row ever names a file that is missing.
export async function takeFiles(
  v2: V2Export,
  folder: string | null,
  store: BlobStore | null,
): Promise<PlanOptions["files"]> {
  const found = new Map<string, { mediaType: string; size: number } | "missing" | "unsupported">();
  for (const b of v2.tables.blobs) {
    const sha = str(b.checksum)?.toLowerCase() ?? "";
    if (found.has(sha)) continue;
    if (!folder || !/^[0-9a-f]{64}$/.test(sha)) {
      found.set(sha, "missing");
      continue;
    }
    const bytes = await readFile(join(folder, sha.slice(0, 2), sha.slice(2, 4), sha)).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      },
    );
    if (!bytes?.length || sha256Of(bytes) !== sha) {
      found.set(sha, "missing");
      continue;
    }
    const mediaType = sniffMediaType(bytes);
    if (!mediaType) {
      found.set(sha, "unsupported");
      continue;
    }
    if (store && !(await store.has(sha))) await store.put(sha, bytes);
    found.set(sha, { mediaType, size: bytes.length });
  }
  return found;
}
