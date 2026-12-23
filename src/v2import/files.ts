import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type BlobStore, sha256Of } from "../documents/blobStore.js";
import { sniffMediaType } from "../documents/sniff.js";
import { textPdf } from "../pdf/text.js";
import type { LeftOut, PlanOptions, V2File } from "./plan.js";
import { str, type V2Export } from "./read.js";

const MAX_TEXT = 512 * 1024;

function saysText(name: string | null, type: string | null): boolean {
  const said = type?.split(";")[0]?.trim().toLowerCase();
  return said === "text/plain" || said === "text/markdown" || /\.(txt|md|markdown)$/i.test(name ?? "");
}

// The words of a plain text or Markdown file, or why there are none to show.
// v2 believed the type it was told, so the bytes decide as well.
export function textOf(
  name: string | null,
  type: string | null,
  bytes: Uint8Array,
): { text: string } | Exclude<LeftOut, "missing"> {
  if (!saysText(name, type)) return "unsupported";
  if (bytes.length > MAX_TEXT) return "text_long";
  const decode = (encoding: string, fatal = false) => new TextDecoder(encoding, { fatal }).decode(bytes);
  let text: string;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = decode("utf-16le");
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = decode("utf-16be");
  else {
    try {
      text = decode("utf-8", true);
    } catch {
      // Older Windows programs.
      text = decode("windows-1252");
    }
  }
  if (!/[^\s\u200b-\u200f\u2060\ufeff\u00ad]/.test(text)) return "text_empty";
  // Control characters are not text, and neither is a file encoded as letters,
  // such as part of an email. A long link among words is.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: finding them is the point.
  if (/[\u0000-\u0008\u000e-\u001a\u001c-\u001f]/.test(text)) return "text_encoded";
  const encoded = text.split(/\s+/).filter((w) => w.length >= 2000 && /^[\w+/=-]+$/.test(w));
  if (encoded.reduce((n, w) => n + w.length, 0) > text.length / 2) return "text_encoded";
  return { text };
}

// One of v2's files, by its checksum there. `stored`: v3's store has it already.
export type FileSource = (
  sha: string,
) => Promise<
  | "missing"
  | "too_large"
  | { mediaType: string | null; size: number; stored: boolean; bytes: () => Promise<Uint8Array> }
>;

// v2 kept a file at <folder>/ab/cd/<sha256>, as v3 does. Each is read whole
// and checked against its hash, in a trial run too.
export const folderSource =
  (folder: string): FileSource =>
  async (sha) => {
    const bytes = await readFile(join(folder, sha.slice(0, 2), sha.slice(2, 4), sha)).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      },
    );
    if (!bytes?.length || sha256Of(bytes) !== sha) return "missing";
    return { mediaType: sniffMediaType(bytes), size: bytes.length, stored: false, bytes: async () => bytes };
  };

// With a store, the files v3 keeps are put there, a text file as a PDF: before
// any database transaction, as an upload does, so no row ever names a file
// that is missing.
export async function takeFiles(
  v2: V2Export,
  source: FileSource | null,
  store: BlobStore | null,
): Promise<PlanOptions["files"]> {
  const found = new Map<string, V2File | LeftOut>();
  for (const b of v2.tables.blobs) {
    const sha = str(b.checksum)?.toLowerCase() ?? "";
    if (found.has(sha) && found.get(sha) !== "unsupported") continue;
    const file = source && /^[0-9a-f]{64}$/.test(sha) ? await source(sha) : "missing";
    if (typeof file === "string") {
      found.set(sha, file);
      continue;
    }
    const { mediaType, size } = file;
    if (mediaType) {
      if (store && !file.stored && !(await store.has(sha))) await store.put(sha, await file.bytes());
      found.set(sha, { sha256: sha, mediaType, size, fromText: false });
      continue;
    }
    const name = str(b.name);
    if (!saysText(name, str(b.mime_type))) {
      // Another record can hold the same bytes under a name that says text.
      found.set(sha, "unsupported");
      continue;
    }
    const bytes = await file.bytes();
    const read = textOf(name, str(b.mime_type), bytes);
    if (typeof read === "string") {
      found.set(sha, read);
      continue;
    }
    const pdf = await textPdf(read.text, bytes);
    if (!pdf) {
      found.set(sha, "text_long");
      continue;
    }
    const pdfSha = sha256Of(pdf.bytes);
    if (store && !(await store.has(pdfSha))) await store.put(pdfSha, pdf.bytes);
    found.set(sha, {
      sha256: pdfSha,
      mediaType: "application/pdf",
      size: pdf.bytes.length,
      fromText: true,
      unshown: pdf.unshown,
    });
  }
  return found;
}
