import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type BlobStore, sha256Of } from "../documents/blobStore.js";
import { sniffMediaType } from "../documents/sniff.js";
import { textPdf } from "../pdf/text.js";
import type { PlanOptions, V2File } from "./plan.js";
import { str, type V2Export, when } from "./read.js";

const MAX_TEXT = 512 * 1024;

// The words of a plain text or Markdown file, or null when it is another
// kind. v2 believed the type it was told, so the bytes decide as well: text
// has no control characters, and no run of 2,000 without a space, which is a
// file encoded as text (part of an email, say).
export function textOf(name: string | null, type: string | null, bytes: Uint8Array): string | null {
  const said = type?.split(";")[0]?.trim().toLowerCase();
  if (said !== "text/plain" && said !== "text/markdown" && !/\.(txt|md|markdown)$/i.test(name ?? ""))
    return null;
  if (bytes.length > MAX_TEXT) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Older Windows programs.
    text = new TextDecoder("windows-1252").decode(bytes);
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: finding them is the point.
  if (!text.trim() || /[\u0000-\u0008\u000e-\u001a\u001c-\u001f]|\S{2000}/.test(text)) return null;
  return text;
}

// v2 kept a file at <folder>/ab/cd/<sha256>, as v3 does. Each is read whole
// and checked against its hash, in a trial run too. With a store, the good
// ones are kept there, and a text file as a PDF: before any database transaction, as an upload does, so
// no row ever names a file that is missing.
export async function takeFiles(
  v2: V2Export,
  folder: string | null,
  store: BlobStore | null,
): Promise<PlanOptions["files"]> {
  const found = new Map<string, V2File | "missing" | "unsupported">();
  for (const b of v2.tables.blobs) {
    const sha = str(b.checksum)?.toLowerCase() ?? "";
    if (found.has(sha) && found.get(sha) !== "unsupported") continue;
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
    if (mediaType) {
      if (store && !(await store.has(sha))) await store.put(sha, bytes);
      found.set(sha, { sha256: sha, mediaType, size: bytes.length, fromText: false });
      continue;
    }
    const name = str(b.name);
    const type = str(b.mime_type);
    const text = textOf(name, type, bytes);
    if (text === null) {
      // Another record can hold the same bytes under a name that says text.
      found.set(sha, "unsupported");
      continue;
    }
    const pdf = await textPdf({
      name: name ?? "document.txt",
      text,
      original: bytes,
      mediaType: type?.startsWith("text/") ? (type.split(";")[0] as string).trim() : "text/plain",
      date: when(b.created_at) ?? new Date(0),
    });
    const pdfSha = sha256Of(pdf);
    if (store && !(await store.has(pdfSha))) await store.put(pdfSha, pdf);
    found.set(sha, { sha256: pdfSha, mediaType: "application/pdf", size: pdf.length, fromText: true });
  }
  return found;
}
