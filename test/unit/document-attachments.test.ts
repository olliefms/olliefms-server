import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import type { BlobStore } from "../../src/documents/blobStore.js";
import { documentAttachments } from "../../src/email/documentPdf.js";
import { AttachmentsUnbuildable } from "../../src/invoices/delivery.js";

// A certificate's pages, merged for email (PI19).

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function pdf(pages: number) {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage();
  return Buffer.from(await d.save());
}

const store = (files: Record<string, Uint8Array>) =>
  ({ get: async (sha: string) => files[sha] ?? null }) as unknown as BlobStore;

describe("documentAttachments", () => {
  it("merges PDF pages and images into one PDF, and sends other images on their own", async () => {
    const blobs = store({ a: await pdf(2), b: PNG, c: Buffer.from("heic") });
    const files = await documentAttachments(blobs, "Certificate.pdf", [
      { sha256: "a", mediaType: "application/pdf" },
      { sha256: "b", mediaType: "image/png" },
      { sha256: "c", mediaType: "image/heic" },
    ]);
    expect(files.map((f) => f.filename)).toEqual(["Certificate.pdf", "Certificate-1.heic"]);
    const merged = await PDFDocument.load(files[0]?.content as Buffer);
    expect(merged.getPageCount()).toBe(3);
  });

  it("sends a lone PDF as it is", async () => {
    const original = await pdf(1);
    const files = await documentAttachments(store({ a: original }), "C.pdf", [
      { sha256: "a", mediaType: "application/pdf" },
    ]);
    expect(files).toHaveLength(1);
    expect(Buffer.compare(files[0]?.content as Buffer, original)).toBe(0);
  });

  it("refuses a page missing from the store or not readable", async () => {
    await expect(
      documentAttachments(store({}), "x.pdf", [{ sha256: "gone", mediaType: "application/pdf" }]),
    ).rejects.toBeInstanceOf(AttachmentsUnbuildable);
    await expect(
      documentAttachments(store({ a: Buffer.from("not a pdf"), b: PNG }), "x.pdf", [
        { sha256: "a", mediaType: "application/pdf" },
        { sha256: "b", mediaType: "image/png" },
      ]),
    ).rejects.toBeInstanceOf(AttachmentsUnbuildable);
  });
});
