import { decodePDFRawStream, PDFDict, PDFDocument, PDFName, type PDFRawStream } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { textPdf, wrap } from "../../src/pdf/text.js";
import { textOf } from "../../src/v2import/files.js";

const bytes = (t: string) => new TextEncoder().encode(t);
const make = async (text: string) => {
  const pdf = await textPdf(text, bytes(text));
  if (!pdf) throw new Error("no PDF");
  return pdf;
};

async function attachedIn(pdf: Uint8Array): Promise<Uint8Array> {
  const doc = await PDFDocument.load(pdf, { throwOnInvalidObject: true });
  for (const [, o] of doc.context.enumerateIndirectObjects()) {
    if (o instanceof PDFDict && o.has(PDFName.of("EF"))) {
      const file = o.lookup(PDFName.of("EF"), PDFDict).lookup(PDFName.of("F"));
      return decodePDFRawStream(file as PDFRawStream).decode();
    }
  }
  throw new Error("nothing attached");
}

describe("a text file as a PDF", () => {
  it("gives the same bytes each time, and holds the original", async () => {
    const text = "Route: Dallas \u2192 Tulsa \u{1f69b}\n\n| a | b |\n\tindented\n";
    const [a, b] = [await make(text), await make(text)];
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
    expect((await PDFDocument.load(a.bytes)).getPageCount()).toBe(1);
    expect(new TextDecoder().decode(await attachedIn(a.bytes))).toBe(text);
  });

  it("starts a new page when one is full, and stops at 200", async () => {
    expect((await PDFDocument.load((await make("line\n".repeat(200))).bytes)).getPageCount()).toBe(4);
    const long = "x\n".repeat(20_000);
    expect(await textPdf(long, bytes(long))).toBeNull();
  });

  it("wraps at spaces, and breaks a word longer than a line", () => {
    expect(wrap("one two three", 8)).toEqual(["one two", "three"]);
    expect(wrap("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrap("    abcdefghij", 8)).toEqual(["    abcd", "efghij"]);
    expect(wrap("")).toEqual([""]);
  });

  it("says how much of it cannot be shown", async () => {
    expect((await make("Why? caf\u00e9 \u2192")).unshown).toBe(0);
    expect((await make("\u6536\u636e")).unshown).toBe(1);
  });
});

describe("which files are text", () => {
  const of = (name: string, type: string | null, content: string | number[]) =>
    textOf(name, type, typeof content === "string" ? bytes(content) : new Uint8Array(content));
  it("goes by the type or the name, and by what is inside", () => {
    expect(of("a.txt", null, "hello")).toEqual({ text: "hello" });
    expect(of("a", "text/plain; charset=utf-8", "hello")).toEqual({ text: "hello" });
    expect(of("a.html", "text/html", "<p>")).toBe("unsupported");
    expect(of("a.txt", "text/plain", " \u200b\n")).toBe("text_empty");
    expect(of("a.txt", "text/plain", "x\u0000y")).toBe("text_encoded");
    expect(of("a.b64.txt", "text/plain", "QUJD".repeat(600))).toBe("text_encoded");
    expect(of("a.txt", "text/plain", "x ".repeat(300_000))).toBe("text_long");
  });
  it("reads older encodings, and an email with a very long link", () => {
    expect(of("a.txt", "text/plain", [0x63, 0x61, 0x66, 0xe9])).toEqual({ text: "caf\u00e9" });
    expect(of("a.txt", "text/plain", [0xff, 0xfe, 0x68, 0, 0x69, 0])).toEqual({ text: "hi" });
    const mail = `Total 5.00\nhttps://click.example/${"a".repeat(3000)}`;
    expect(of("a.txt", "text/plain", mail)).toEqual({ text: mail });
  });
});
