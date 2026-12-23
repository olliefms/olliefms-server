import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { AwsClient } from "aws4fetch";
import type { DocumentsConfig } from "../config.js";
import { currentTenantId, DEFAULT_TENANT_ID } from "../tenancy/context.js";

// Where a document's bytes live. Files are content-addressed: the key is the
// SHA-256 of the bytes, lowercase hex, so the same bytes are kept once and a
// stored file can never change under its records. Every record about a file
// (its pages, links, who uploaded it) is in Postgres; the store holds bytes
// only. It is listed only by `document purge`, to sweep orphans.
//
// put is idempotent (the same key always means the same bytes). No call here
// runs inside a database transaction: a route writes the bytes first, then
// the rows, so a row never names bytes that are missing. Bytes whose rows were
// never written (a crash, or a write refused after the bytes went in) are left
// behind: harmless, and `document purge` deletes files with no blob row once
// they are a day old. An upload of bytes already stored (an old orphan, or a
// file whose rows a purge just deleted) can meet a purge deleting them; the
// upload checks with `has` after its rows commit and writes them again (see
// lockBlob in src/documents/store.ts).

// Every call works in the current tenant's part of the store
// (docs/operations/tenancy.md): the default tenant's files sit where they
// always did, and any other tenant's under t/<tenant id>/, so a tenant never
// reads, lists or deletes another's bytes.
export interface BlobStore {
  readonly kind: "fs" | "s3";
  put(sha256: string, bytes: Uint8Array): Promise<void>;
  // Null when the store has no such key.
  get(sha256: string): Promise<Uint8Array | null>;
  has(sha256: string): Promise<boolean>;
  delete(sha256: string): Promise<void>;
  // Every stored key with its last change, in no particular order.
  list(): AsyncIterable<{ sha256: string; modifiedAt: Date }>;
  // Everything in the current tenant's part of the store, half-written files
  // too. Throws in the default tenant, whose part holds every other's.
  wipe(): Promise<void>;
}

const WIPE_AT_ONCE = 8;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function checkedKey(sha256: string): string {
  if (!SHA256_HEX.test(sha256)) throw new Error("blob key is not a SHA-256");
  return sha256;
}

// ab/cd/abcd…: two levels of 256 directories keep each directory small.
const shardOf = (sha256: string) => join(sha256.slice(0, 2), sha256.slice(2, 4), sha256);

// The store prefix of the tenant the code runs as: none for the default tenant
// (and for code outside any tenant), t/<id> for any other.
export function blobNamespace(): string | undefined {
  const t = currentTenantId();
  return !t || t === DEFAULT_TENANT_ID ? undefined : join("t", t);
}

function ownNamespace(): string {
  const ns = blobNamespace();
  if (!ns) throw new Error("the default tenant's files are never wiped");
  return ns;
}

export function fsBlobStore(root: string): BlobStore {
  const root0 = resolve(root);
  // The tenant's own directory, read at each call.
  const baseOf = () => {
    const ns = blobNamespace();
    return ns ? join(root0, ns) : root0;
  };
  const pathOf = (sha256: string) => join(baseOf(), shardOf(checkedKey(sha256)));
  return {
    kind: "fs",
    async put(sha256, bytes) {
      const target = pathOf(sha256);
      if (await exists(target)) return;
      await mkdir(dirname(target), { recursive: true });
      // Written whole to a temporary name, flushed, then renamed: a reader sees
      // the whole file or none.
      const temp = `${target}.${randomUUID()}.tmp`;
      const handle = await open(temp, "wx", 0o640);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, target);
    },
    async get(sha256) {
      try {
        return new Uint8Array(await readFile(pathOf(sha256)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },
    has: (sha256) => exists(pathOf(sha256)),
    async delete(sha256) {
      await rm(pathOf(sha256), { force: true });
    },
    async wipe() {
      await rm(join(root0, ownNamespace()), { recursive: true, force: true });
    },
    async *list() {
      // The default tenant's directory holds t/ too; only two-hex shards are
      // its own.
      const base = baseOf();
      for (const a of await dirOf(base)) {
        if (!/^[0-9a-f]{2}$/.test(a)) continue;
        for (const b of await dirOf(join(base, a))) {
          for (const name of await dirOf(join(base, a, b))) {
            if (!SHA256_HEX.test(name)) continue;
            const info = await stat(join(base, a, b, name)).catch(() => null);
            if (info?.isFile()) yield { sha256: name, modifiedAt: info.mtime };
          }
        }
      }
    },
  };
}

async function dirOf(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

export class BlobStoreError extends Error {}

type S3Settings = NonNullable<DocumentsConfig["s3"]>;
type Secret = S3Settings["accessKeyId"];

async function secretOf(secret: Secret): Promise<string> {
  if ("value" in secret) return secret.value;
  return (await readFile(secret.file, "utf8")).trim();
}

// An S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Backblaze B2, Wasabi),
// signed with SigV4. Objects are written under documents/<shard>, private;
// the server streams them to callers, so the bucket never needs a public URL.
export function s3BlobStore(settings: S3Settings, fetcher: typeof fetch = fetch): BlobStore {
  let client: Promise<AwsClient> | undefined;
  const clientOf = () => {
    client ??= (async () =>
      new AwsClient({
        accessKeyId: await secretOf(settings.accessKeyId),
        secretAccessKey: await secretOf(settings.secretAccessKey),
        region: settings.region,
        service: "s3",
        retries: 2,
      }))().catch((err) => {
      client = undefined;
      throw err;
    });
    return client;
  };
  // documents/ for the default tenant, documents/t/<id>/ for any other.
  const prefixOf = () => {
    const ns = blobNamespace();
    return ns ? `documents/${ns}/` : "documents/";
  };
  const urlOf = (sha256: string) => {
    const key = `${prefixOf()}${shardOf(checkedKey(sha256))}`;
    const endpoint = new URL(settings.endpoint);
    if (settings.forcePathStyle)
      return `${endpoint.origin}${endpoint.pathname.replace(/\/$/, "")}/${settings.bucket}/${key}`;
    return `${endpoint.protocol}//${settings.bucket}.${endpoint.host}${endpoint.pathname.replace(/\/$/, "")}/${key}`;
  };
  const bucketUrl = () => {
    const endpoint = new URL(settings.endpoint);
    const path = endpoint.pathname.replace(/\/$/, "");
    return settings.forcePathStyle
      ? `${endpoint.origin}${path}/${settings.bucket}`
      : `${endpoint.protocol}//${settings.bucket}.${endpoint.host}${path}`;
  };
  const send = async (method: string, sha256: string, body?: Uint8Array) => {
    const aws = await clientOf();
    const init: RequestInit = { method };
    if (body) {
      init.body = body as Uint8Array<ArrayBuffer>;
      init.headers = {
        "content-type": "application/octet-stream",
        "x-amz-content-sha256": createHash("sha256").update(body).digest("hex"),
      };
    }
    const request = await aws.sign(urlOf(sha256), init);
    return fetcher(request);
  };
  return {
    kind: "s3",
    async put(sha256, bytes) {
      const res = await send("PUT", sha256, bytes);
      if (!res.ok) throw new BlobStoreError(`S3 PUT answered ${res.status}`);
      await res.body?.cancel();
    },
    async get(sha256) {
      const res = await send("GET", sha256);
      if (res.status === 404) {
        await res.body?.cancel();
        return null;
      }
      if (!res.ok) throw new BlobStoreError(`S3 GET answered ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    async has(sha256) {
      const res = await send("HEAD", sha256);
      await res.body?.cancel();
      if (res.status === 404) return false;
      if (!res.ok) throw new BlobStoreError(`S3 HEAD answered ${res.status}`);
      return true;
    },
    async delete(sha256) {
      const res = await send("DELETE", sha256);
      await res.body?.cancel();
      if (!res.ok && res.status !== 404) throw new BlobStoreError(`S3 DELETE answered ${res.status}`);
    },
    // A PUT is whole or not there, so what is listed is all there is.
    async wipe() {
      ownNamespace();
      const keys: string[] = [];
      for await (const { sha256 } of this.list()) keys.push(sha256);
      for (let i = 0; i < keys.length; i += WIPE_AT_ONCE)
        await Promise.all(keys.slice(i, i + WIPE_AT_ONCE).map((k) => this.delete(k)));
    },
    async *list() {
      const aws = await clientOf();
      let token: string | undefined;
      const prefix = prefixOf();
      // Exactly prefix + ab/cd/<sha>: the default tenant's prefix also holds
      // every other tenant's under t/.
      const own = new RegExp(
        `^${prefix.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{64}$`,
      );
      do {
        const url = new URL(`${bucketUrl()}/`);
        url.searchParams.set("list-type", "2");
        url.searchParams.set("prefix", prefix);
        if (token) url.searchParams.set("continuation-token", token);
        const res = await fetcher(await aws.sign(url.toString(), { method: "GET" }));
        if (!res.ok) {
          await res.body?.cancel();
          throw new BlobStoreError(`S3 LIST answered ${res.status}`);
        }
        const xml = await res.text();
        for (const [, item] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = /<Key>([^<]*)<\/Key>/.exec(item ?? "")?.[1] ?? "";
          const modified = /<LastModified>([^<]*)<\/LastModified>/.exec(item ?? "")?.[1];
          const name = key.slice(key.lastIndexOf("/") + 1);
          if (own.test(key) && SHA256_HEX.test(name) && modified)
            yield { sha256: name, modifiedAt: new Date(modified) };
        }
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
          ? unxml(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1])
          : undefined;
      } while (token);
    },
  };
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unxml = (text: string | undefined) =>
  text?.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML_ENTITIES[name] ?? "");

export function blobStoreFor(config: DocumentsConfig): BlobStore {
  if (config.store === "s3") {
    if (!config.s3) throw new Error("DOCUMENT_STORE=s3 without S3 settings");
    return s3BlobStore(config.s3);
  }
  return fsBlobStore(config.path ?? "./data/documents");
}
