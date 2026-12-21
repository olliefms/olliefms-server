import { PDFDocument } from "pdf-lib";
import type { BlobStore } from "../documents/blobStore.js";
import { AttachmentsUnbuildable, jpegOrientation, placeImage } from "../invoices/delivery.js";

type Page = { sha256: string; mediaType: string };
type File = { filename: string; contentType: string; content: Buffer };

// A document's pinned pages as attachments: PDF pages and PNG or JPEG
// images merged into one PDF named `filename`; any other image (HEIC, WebP,
// TIFF) as a file of its own after it. Built by the email.send job when it
// sends (PI19), as an invoice's files are.
export async function documentAttachments(
  blobs: BlobStore,
  filename: string,
  pages: Page[],
): Promise<File[]> {
  const bytesOf = async (sha: string) => {
    const b = await blobs.get(sha);
    if (!b)
      throw new AttachmentsUnbuildable(
        `a document page is missing from the blob store (${sha.slice(0, 12)})`,
      );
    return b;
  };
  const parse = async <T>(f: () => Promise<T>) => {
    try {
      return await f();
    } catch (err) {
      throw new AttachmentsUnbuildable(`a page could not be read: ${(err as Error).message}`);
    }
  };
  // One PDF goes as it is, so a filled form (an ACORD 25) keeps its fields.
  const [only] = pages;
  if (pages.length === 1 && only?.mediaType === "application/pdf") {
    return [{ filename, contentType: "application/pdf", content: Buffer.from(await bytesOf(only.sha256)) }];
  }
  const merged = await PDFDocument.create();
  const loose: File[] = [];
  for (const p of pages) {
    const bytes = await bytesOf(p.sha256);
    if (p.mediaType === "application/pdf") {
      const src = await parse(() => PDFDocument.load(bytes, { ignoreEncryption: true }));
      for (const page of await parse(() => merged.copyPages(src, src.getPageIndices()))) merged.addPage(page);
    } else if (p.mediaType === "image/png" || p.mediaType === "image/jpeg") {
      const img = await parse(() =>
        p.mediaType === "image/png" ? merged.embedPng(bytes) : merged.embedJpg(bytes),
      );
      placeImage(merged.addPage([612, 792]), img, p.mediaType === "image/jpeg" ? jpegOrientation(bytes) : 1);
    } else {
      const ext = p.mediaType.slice(6);
      loose.push({
        filename: `${filename.replace(/\.pdf$/i, "")}-${loose.length + 1}.${ext}`,
        contentType: p.mediaType,
        content: Buffer.from(bytes),
      });
    }
  }
  const out: File[] = [];
  if (merged.getPageCount()) {
    out.push({
      filename,
      contentType: "application/pdf",
      content: Buffer.from(await merged.save({ useObjectStreams: true })),
    });
  }
  return [...out, ...loose];
}
