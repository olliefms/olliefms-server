import { PDFDocument, PDFName } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { textPdf, wrap } from "../../src/pdf/text.js";
import { textOf } from "../../src/v2import/files.js";

const bytes = (t: string) => new TextEncoder().encode(t);
const make = (text: string, name = "a.md") =>
  textPdf({ name, text, original: bytes(text), mediaType: "text/markdown", date: new Date(0) });

describe("a text file as a PDF", () => {
  it("gives the same bytes each time, and holds the original", async () => {
    const text = "Route: Dallas \u2192 Tulsa \u{1f69b}\n\n| a | b |\n\tindented\n";
    const [a, b] = [await make(text), await make(text)];
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    const doc = await PDFDocument.load(a);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.catalog.get(PDFName.of("Names"))).toBeDefined();
  });

  it("starts a new page when one is full", async () => {
    expect((await PDFDocument.load(await make("line\n".repeat(200)))).getPageCount()).toBe(4);
  });

  it("wraps at spaces, and breaks a word longer than a line", () => {
    expect(wrap("one two three", 8)).toEqual(["one two", "three"]);
    expect(wrap("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrap("    abcdefghij", 8)).toEqual(["    abcd", "efghij"]);
    expect(wrap("")).toEqual([""]);
  });

  it("takes names in any alphabet", async () => {
    await expect(make("x", "\u6536\u636e \u{1f69b}.txt")).resolves.toBeDefined();
  });
});

describe("which files are text", () => {
  it("goes by the type or the name, and by what is inside", () => {
    expect(textOf("a.txt", null, bytes("hello"))).toBe("hello");
    expect(textOf("a", "text/plain; charset=utf-8", bytes("hello"))).toBe("hello");
    expect(textOf("a.html", "text/html", bytes("<p>"))).toBeNull();
    expect(textOf("a.txt", "text/plain", bytes("  \n"))).toBeNull();
    expect(textOf("a.txt", "text/plain", bytes("x\u0000y"))).toBeNull();
    expect(textOf("a.b64.txt", "text/plain", bytes("QUJD".repeat(600)))).toBeNull();
    expect(textOf("a.txt", "text/plain", new Uint8Array([0x63, 0x61, 0x66, 0xe9]))).toBe("caf\u00e9");
  });
});
