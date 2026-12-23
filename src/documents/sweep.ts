import { inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { blob, v2UploadPart } from "../db/schema/index.js";
import type { BlobStore } from "./blobStore.js";
import { lockBlob } from "./store.js";

// Deleting files from the document store, each only once nothing names it.

const ORPHAN_AGE_MS = 24 * 3600_000;
const BATCH = 500;

// Of these keys, those that neither a blob row nor a v2 export being sent
// (src/v2import/uploads.ts) names now.
async function withoutRow(db: Pick<Db, "select">, keys: string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const rows = await db.select({ sha256: blob.sha256 }).from(blob).where(inArray(blob.sha256, keys));
  const parts = await db
    .select({ sha256: v2UploadPart.sha256 })
    .from(v2UploadPart)
    .where(inArray(v2UploadPart.sha256, keys));
  const known = new Set([...rows, ...parts].map((r) => r.sha256));
  return keys.filter((k) => !known.has(k));
}

export async function orphansOf(db: Db, store: BlobStore, now: number): Promise<string[]> {
  const found: string[] = [];
  let batch: string[] = [];
  for await (const item of store.list()) {
    if (now - item.modifiedAt.getTime() < ORPHAN_AGE_MS) continue;
    batch.push(item.sha256);
    if (batch.length >= BATCH) {
      found.push(...(await withoutRow(db, batch)));
      batch = [];
    }
  }
  found.push(...(await withoutRow(db, batch)));
  return found;
}

// Deletes files, each only while no blob row names it: an upload of the same
// bytes may have recreated the row since. The check and the delete run under
// the file's lock (lockBlob), so an upload whose rows commit meanwhile either
// keeps its file or, finding it gone after its commit, writes it again. The one
// store call made inside a transaction, on purpose. Returns how many the store
// refused.
export async function deleteFiles(db: Db, store: BlobStore, keys: string[]): Promise<number> {
  let failed = 0;
  for (let i = 0; i < keys.length; i += BATCH) {
    for (const sha of await withoutRow(db, keys.slice(i, i + BATCH))) {
      try {
        await db.transaction(async (tx) => {
          await lockBlob(tx, sha, false);
          if ((await withoutRow(tx, [sha])).length) await store.delete(sha);
        });
      } catch {
        failed += 1;
      }
    }
  }
  return failed;
}
