import { and, inArray, isNull } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { lockForTenant, lockForTenantShared } from "../db/locks.js";
import { blob, v2UploadPart } from "../db/schema/index.js";
import type { BlobStore } from "./blobStore.js";
import { lockBlob } from "./store.js";

// Deleting files from the document store, each only once nothing names it.

// An import names thousands of files at once, too many to lock one by one: it
// takes this lock alone, and each deletion shares it.
const FILES_LOCK = 0x66696c65;
export const holdDeletions = (tx: Tx) => lockForTenant(tx, FILES_LOCK);
const shareFiles = (tx: Tx) => lockForTenantShared(tx, FILES_LOCK);

const ORPHAN_AGE_MS = 24 * 3600_000;
const BATCH = 500;

// Of these keys, those that neither a blob row nor a v2 export being sent
// (src/v2import/uploads.ts) names now.
export async function withoutRow(db: Pick<Db, "select">, keys: string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const rows = await db.select({ sha256: blob.sha256 }).from(blob).where(inArray(blob.sha256, keys));
  const parts = await db
    .select({ sha256: v2UploadPart.sha256 })
    .from(v2UploadPart)
    .where(and(inArray(v2UploadPart.sha256, keys), isNull(v2UploadPart.droppedAt)));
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

// The check and the delete run under the file's lock (lockBlob), so an upload
// whose rows commit meanwhile either keeps its file or, finding it gone after
// its commit, writes it again. The one store call made inside a transaction, on
// purpose.
export async function lockForDeletion(tx: Tx, sha: string) {
  await shareFiles(tx);
  await lockBlob(tx, sha, false);
}
export async function deleteUnnamed(tx: Tx, store: BlobStore, sha: string) {
  if ((await withoutRow(tx, [sha])).length) await store.delete(sha);
}

// Deletes files, each only while no blob row names it: an upload of the same
// bytes may have recreated the row since. Returns how many the store refused.
export async function deleteFiles(db: Db, store: BlobStore, keys: string[]): Promise<number> {
  let failed = 0;
  for (let i = 0; i < keys.length; i += BATCH) {
    for (const sha of await withoutRow(db, keys.slice(i, i + BATCH))) {
      try {
        await db.transaction(async (tx) => {
          await lockForDeletion(tx, sha);
          await deleteUnnamed(tx, store, sha);
        });
      } catch {
        failed += 1;
      }
    }
  }
  return failed;
}
