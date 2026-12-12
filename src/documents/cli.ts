import { inArray } from "drizzle-orm";
import { type AuditDraft, audited } from "../cli/audit.js";
import { usage } from "../cli/errors.js";
import type { Command } from "../cli/runner.js";
import type { Db } from "../db/client.js";
import { blob } from "../db/schema/index.js";
import { type BlobStore, blobStoreFor } from "./blobStore.js";
import { lockBlob, purgeArchived } from "./store.js";

// Documents are archived, never deleted, by the API. This is the one way to
// delete them for good: archived documents older than a date, and the files
// no remaining page names. It also sweeps orphans: files in the store with no
// blob row, more than a day old (an upload that crashed or was refused after
// its bytes went in). Audited.

const ORPHAN_AGE_MS = 24 * 3600_000;
const BATCH = 500;

// Of these keys, those with no blob row now.
async function withoutRow(db: Pick<Db, "select">, keys: string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const rows = await db.select({ sha256: blob.sha256 }).from(blob).where(inArray(blob.sha256, keys));
  const known = new Set(rows.map((r) => r.sha256));
  return keys.filter((k) => !known.has(k));
}

async function orphansOf(db: Db, store: BlobStore, now: number): Promise<string[]> {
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
async function deleteFiles(db: Db, store: BlobStore, keys: string[]): Promise<number> {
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

const purge: Command = {
  name: "document purge",
  synopsis: "--archived-before YYYY-MM-DD [--dry-run]",
  summary:
    "Delete for good documents archived before the date (never one that backs a live invoice), with their " +
    "pages, links and access log, and remove files no remaining page uses from the document store, " +
    "and files more than a day old that no record names. --dry-run counts and deletes nothing.",
  options: { "archived-before": { type: "string" }, "dry-run": { type: "boolean" } },
  prepare(input, { config }) {
    const value = input.string("archived-before");
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
      throw usage("--archived-before must be a date, YYYY-MM-DD");
    }
    const before = new Date(`${value}T00:00:00Z`);
    if (before.getTime() > Date.now()) throw usage("--archived-before must not be in the future");
    const dryRun = input.flag("dry-run");
    return async ({ db }) => {
      const store = blobStoreFor(config.documents);
      if (dryRun) {
        const counted = await db.transaction((tx) => purgeArchived(tx, before, true));
        const orphans = await orphansOf(db, store, Date.now());
        return {
          data: {
            dryRun: true,
            documents: counted.documents,
            kept: counted.kept,
            files: counted.blobs.length,
            orphans: orphans.length,
          },
          text: [
            `would delete ${counted.documents} archived documents and ${counted.blobs.length} files`,
            `kept (backing a live invoice): ${counted.kept}`,
            `would delete ${orphans.length} orphaned files`,
          ],
        };
      }
      const draft: AuditDraft = { target: value, detail: { archivedBefore: value } };
      const done = await audited(db, "document purge", draft, async (tx) => {
        const result = await purgeArchived(tx, before, false);
        Object.assign(draft.detail, {
          documents: result.documents,
          kept: result.kept,
          files: result.blobs.length,
        });
        return result;
      });
      // After commit: a file whose row is gone is never served again.
      const orphans = await orphansOf(db, store, Date.now());
      const failed = await deleteFiles(db, store, [...done.blobs, ...orphans]);
      return {
        data: {
          dryRun: false,
          documents: done.documents,
          kept: done.kept,
          files: done.blobs.length,
          orphans: orphans.length,
          filesFailed: failed,
        },
        text: [
          `deleted ${done.documents} archived documents, ${done.blobs.length} of their files and ` +
            `${orphans.length} orphaned files`,
          `kept (backing a live invoice): ${done.kept}`,
          ...(failed ? [`files the store refused to delete (left behind, harmless): ${failed}`] : []),
        ],
      };
    };
  },
};

export const documentCommands: readonly Command[] = [purge];
