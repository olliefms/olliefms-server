import { createHash } from "node:crypto";
import { and, count, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { v2Upload, v2UploadPart } from "../db/schema/index.js";
import { type BlobStore, sha256Of } from "../documents/blobStore.js";
import { sniffMediaType } from "../documents/sniff.js";
import { lockBlob } from "../documents/store.js";
import { deleteFiles, deleteUnnamed, lockForDeletion } from "../documents/sweep.js";
import { conflict, notFound, Problem } from "../http/problems.js";
import { refuseWhileRunning } from "./active.js";
import type { FileSource } from "./files.js";
import { type Manifest, type ManifestTable, parseExport, V2_TABLES, type V2Export } from "./read.js";

// An export sent through the API: first what it holds, then its bytes in
// parts, in any order and as often as it takes. The bytes go to the document
// store under their hash, where a file v3 keeps can stay after the import.

// A proxy or a cloud's load balancer often stops at 32 MB.
export const PART_MAX = 25 * 1024 * 1024;
// Read into memory whole by a run.
export const TABLES_MAX = 100 * 1024 * 1024;
export const FILES_MAX = 20 * 1024 * 1024 * 1024;
export const FILES_MAX_COUNT = 100_000;
export const UPLOAD_DAYS = 30;
const CHUNK = 1000;
const MISSING_SHOWN = 1000;

export type Part = { sha256: string; size: number };
export type UploadManifest = Manifest<ManifestTable & { parts: Part[] }> & { files: Part[] | null };

const UPLOAD_LOCK = 0x76327570;
// Held by whatever changes the upload or queues a run of it.
export const lockUpload = (tx: Tx) => lockForTenant(tx, UPLOAD_LOCK);

const invalid = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path, message }],
  });
const nothingSent = () => notFound("No v2 export has been sent, or it was deleted");

// Of the rows, those the export holds now.
const wanted = isNull(v2UploadPart.droppedAt);

const total = (parts: readonly Part[]) => parts.reduce((n, p) => n + p.size, 0);

function partsOf(m: UploadManifest): Part[] {
  const tables = V2_TABLES.flatMap((t) => m.tables?.[t]?.parts ?? []);
  if (tables.some((p) => p.size > PART_MAX))
    throw invalid("tables", `a part may be at most ${PART_MAX} bytes`);
  if (total(tables) > TABLES_MAX) {
    throw new Problem(
      413,
      "payload-too-large",
      "Payload Too Large",
      `The records come to more than ${TABLES_MAX / 1024 / 1024} MB, the most that can be imported this way. ` +
        "Whoever runs the server can import them with its command line",
    );
  }
  const files = m.files ?? [];
  if (total(files) > FILES_MAX) {
    throw new Problem(
      413,
      "payload-too-large",
      "Payload Too Large",
      `The files come to more than ${FILES_MAX / 1024 ** 3} GB, the most that can be sent this way`,
    );
  }
  const all = new Map<string, Part>();
  for (const p of [...tables, ...files]) {
    if ((all.get(p.sha256)?.size ?? p.size) !== p.size)
      throw invalid("files", `${p.sha256} is given two sizes`);
    all.set(p.sha256, p);
  }
  return [...all.values()];
}

// Starts sending an export, in place of one sent before. Sending the same one
// again goes on where it stopped. Parts it no longer has are dropped.
export async function startUpload(tx: Tx, by: string, m: UploadManifest, now = new Date()) {
  const parts = partsOf(m);
  const digest = createHash("sha256").update(JSON.stringify(m)).digest("hex");
  await lockUpload(tx);
  await refuseWhileRunning(tx);
  const [before] = await tx.select().from(v2Upload);
  if (before?.digest === digest) {
    await tx.update(v2Upload).set({ usedAt: now });
    return;
  }
  await tx.delete(v2Upload);
  const { files: _, ...manifest } = m;
  await tx.insert(v2Upload).values({ manifest, digest, createdBy: by, createdAt: now, usedAt: now });
  const had = await tx.select({ sha256: v2UploadPart.sha256 }).from(v2UploadPart).where(wanted);
  const keep = new Set(parts.map((p) => p.sha256));
  const gone = had.filter((p) => !keep.has(p.sha256));
  for (let i = 0; i < gone.length; i += CHUNK) {
    await tx
      .update(v2UploadPart)
      .set({ droppedAt: now })
      .where(
        inArray(
          v2UploadPart.sha256,
          gone.slice(i, i + CHUNK).map((p) => p.sha256),
        ),
      );
  }
  for (let i = 0; i < parts.length; i += CHUNK) {
    await tx
      .insert(v2UploadPart)
      .values(parts.slice(i, i + CHUNK))
      .onConflictDoUpdate({
        target: [v2UploadPart.tenantId, v2UploadPart.sha256],
        // A size said wrongly before is not kept; one received was measured.
        // One dropped is sent again: its file may be gone already.
        set: {
          size: sql`case when ${v2UploadPart.receivedAt} is null or ${v2UploadPart.droppedAt} is not null
            then excluded.size else ${v2UploadPart.size} end`,
          receivedAt: sql`case when ${v2UploadPart.droppedAt} is null then ${v2UploadPart.receivedAt} end`,
          droppedAt: null,
        },
      });
  }
}

// One part's bytes. `authorize` judges the caller in the write's transaction.
export async function receivePart(
  db: Db,
  store: BlobStore,
  sha256: string,
  bytes: Uint8Array,
  authorize: (tx: Tx) => Promise<unknown>,
) {
  const mine = and(eq(v2UploadPart.sha256, sha256), wanted);
  const [part] = await db.select().from(v2UploadPart).where(mine);
  if (!part) throw notFound("The export being sent has no such part");
  if (part.receivedAt) return;
  if (bytes.length !== part.size || sha256Of(bytes) !== sha256) {
    throw invalid("body", "these are not the bytes this hash and size were given for");
  }
  await store.put(sha256, bytes);
  try {
    await db.transaction(
      async (tx) => {
        await authorize(tx);
        await lockBlob(tx, sha256, true);
        const done = await tx
          .update(v2UploadPart)
          .set({ receivedAt: new Date(), mediaType: sniffMediaType(bytes) })
          .where(mine);
        if (!done.rowCount) throw conflict("Another export was sent meanwhile, and it has no such part");
      },
      { isolationLevel: "read committed" },
    );
  } catch (err) {
    // While the part is wanted its row keeps the file, and drops it later.
    await deleteFiles(db, store, [sha256]).catch(() => {});
    throw err;
  }
  // Deleted between the two by a sweep that saw no row for it (lockBlob).
  if (!(await store.has(sha256))) await store.put(sha256, bytes);
}

// Forgets the export. Its files go after it (sweepDropped).
export async function dropUpload(tx: Tx) {
  await lockUpload(tx);
  await refuseWhileRunning(tx);
  await tx.delete(v2Upload);
  await tx.update(v2UploadPart).set({ droppedAt: new Date() }).where(wanted);
}

// Notes a file before it is stored that no document names yet, so that it goes
// again if none ever does.
export async function noteLoose(db: Db, sha256: string, size: number) {
  await db.insert(v2UploadPart).values({ sha256, size, droppedAt: new Date() }).onConflictDoNothing();
}

const SWEEP_AT_ONCE = 4;

// Deletes up to `limit` dropped files, or forgets them where a document names
// them. A row goes with its file, so one the store refuses, or a restart, only
// leaves the rest for the next time. Returns how many rows are left.
export async function sweepDropped(db: Db, store: BlobStore, limit: number): Promise<number> {
  const dropped = isNotNull(v2UploadPart.droppedAt);
  const rows = await db
    .select({ sha256: v2UploadPart.sha256 })
    .from(v2UploadPart)
    .where(dropped)
    .orderBy(v2UploadPart.droppedAt, v2UploadPart.sha256)
    .limit(limit);
  let refused: unknown;
  for (let i = 0; i < rows.length; i += SWEEP_AT_ONCE) {
    const done = await Promise.allSettled(
      rows.slice(i, i + SWEEP_AT_ONCE).map(({ sha256 }) =>
        db.transaction(
          async (tx) => {
            await lockForDeletion(tx, sha256);
            const gone = await tx
              .delete(v2UploadPart)
              .where(and(eq(v2UploadPart.sha256, sha256), dropped))
              .returning({ sha256: v2UploadPart.sha256 });
            if (gone.length) await deleteUnnamed(tx, store, sha256);
          },
          { isolationLevel: "read committed" },
        ),
      ),
    );
    refused ??= done.find((d) => d.status === "rejected")?.reason;
  }
  if (refused) throw refused;
  const [left] = await db.select({ n: count() }).from(v2UploadPart).where(dropped);
  return left?.n ?? 0;
}

const fits = and(wanted, lte(v2UploadPart.size, PART_MAX));
const awaited = and(isNull(v2UploadPart.receivedAt), fits);

export const currentUpload = async (tx: Pick<Tx, "select">) => (await tx.select().from(v2Upload))[0];

export async function uploadState(tx: Pick<Tx, "select">) {
  const upload = await currentUpload(tx);
  if (!upload) return null;
  const size = sql<string>`coalesce(sum(${v2UploadPart.size}), 0)`;
  const [all] = await tx.select({ n: count(), bytes: size }).from(v2UploadPart).where(fits);
  const [got] = await tx
    .select({ n: count(), bytes: size })
    .from(v2UploadPart)
    .where(and(wanted, isNotNull(v2UploadPart.receivedAt)));
  const missing = await tx
    .select({ sha256: v2UploadPart.sha256 })
    .from(v2UploadPart)
    .where(awaited)
    .orderBy(v2UploadPart.sha256)
    .limit(MISSING_SHOWN);
  const parts = { total: all?.n ?? 0, received: got?.n ?? 0 };
  return {
    exportedAt: (upload.manifest as UploadManifest).exportedAt ?? null,
    startedAt: upload.createdAt.toISOString(),
    deletedAfter: new Date(upload.usedAt.getTime() + UPLOAD_DAYS * 86_400_000).toISOString(),
    parts,
    bytes: { total: Number(all?.bytes), received: Number(got?.bytes) },
    complete: parts.received >= parts.total,
    missing: missing.map((p) => p.sha256),
  };
}

export async function requireComplete(tx: Tx) {
  const upload = await currentUpload(tx);
  if (!upload) throw nothingSent();
  const [left] = await tx.select({ n: count() }).from(v2UploadPart).where(awaited);
  if (left?.n) {
    throw new Problem(
      409,
      "upload-incomplete",
      "Conflict",
      `${left.n} parts of the export have not been received yet`,
    );
  }
  return upload;
}

// ---- for a run ----

export async function readUpload(manifest: UploadManifest, store: BlobStore): Promise<V2Export> {
  return parseExport(manifest, async (table) => {
    const parts: Uint8Array[] = [];
    for (const p of table.parts) {
      const bytes = await store.get(p.sha256);
      if (!bytes) return null;
      parts.push(bytes);
    }
    return Buffer.concat(parts);
  });
}

export async function uploadSource(db: Db, store: BlobStore): Promise<FileSource> {
  const parts = new Map((await db.select().from(v2UploadPart).where(wanted)).map((p) => [p.sha256, p]));
  return async (sha) => {
    const part = parts.get(sha);
    if (!part) return "missing";
    if (!part.receivedAt) return "too_large";
    return {
      mediaType: part.mediaType,
      size: part.size,
      stored: true,
      bytes: async () => {
        const bytes = await store.get(sha);
        if (!bytes) throw new Error("a part of the export is gone from the document store");
        return bytes;
      },
    };
  };
}

// The parts the store no longer has are asked for again. Returns how many.
export async function recheckStored(db: Db, store: BlobStore): Promise<number> {
  const parts = await db
    .select({ sha256: v2UploadPart.sha256 })
    .from(v2UploadPart)
    .where(and(wanted, isNotNull(v2UploadPart.receivedAt)));
  const lost: string[] = [];
  for (let i = 0; i < parts.length; i += 16) {
    await Promise.all(
      parts.slice(i, i + 16).map(async (p) => {
        if (!(await store.has(p.sha256))) lost.push(p.sha256);
      }),
    );
  }
  for (let i = 0; i < lost.length; i += CHUNK) {
    await db
      .update(v2UploadPart)
      .set({ receivedAt: null, mediaType: null })
      .where(inArray(v2UploadPart.sha256, lost.slice(i, i + CHUNK)));
  }
  return lost.length;
}
