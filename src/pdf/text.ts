import { PDFDocument, type PDFPage, rgb, StandardFonts } from "pdf-lib";
import { PAGE, printable } from "./document.js";

// A plain text file as a PDF: fixed width, so columns and indents stay in
// line, with the file itself attached inside, because Courier's encoding
// cannot show every character. The same input always gives the same bytes.

const SIZE = 9;
const LEADING = 12;
const COLUMNS = Math.floor((PAGE.width - 2 * PAGE.margin) / (SIZE * 0.6));
const LINES = Math.floor((PAGE.height - 2 * PAGE.margin) / LEADING);

const PLAIN: Array<[RegExp, string]> = [
  [/\u2192/g, "->"],
  [/\u2190/g, "<-"],
  [/[\u2022\u25cf\u25aa]/g, "*"],
  [/\u2026/g, "..."],
  [/\u20ac/g, "EUR"],
  [/\u2122/g, "(TM)"],
  [/\u2212/g, "-"],
  [/\u2264/g, "<="],
  [/\u2265/g, ">="],
  [/[\u2705\u2713\u2714\u2611]/g, "[x]"],
  [/\u2610/g, "[ ]"],
  [/[\u2500-\u257f]/g, "-"],
  [/[\u2000-\u200a\u202f]/g, " "],
  // Marks that show nothing by themselves.
  [/[\u200b-\u200f\u2060\ufeff\u00ad]|\ufe0e|\ufe0f/g, ""],
];

function plain(line: string): string {
  let text = line.normalize("NFC");
  for (const [from, to] of PLAIN) text = text.replace(from, to);
  // One "?" for a character outside the basic plane, not one per half.
  return printable(text.replace(/[\u{10000}-\u{10ffff}]/gu, "?"));
}

// Breaks at spaces where it can, and inside a word longer than a line.
export function wrap(line: string, columns = COLUMNS): string[] {
  const out: string[] = [];
  let rest = line.trimEnd();
  while (rest.length > columns) {
    const space = rest.lastIndexOf(" ", columns);
    const at = space > 0 && rest.slice(0, space).trim() ? space : columns;
    out.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  out.push(rest);
  return out;
}

const expandTabs = (line: string) => {
  let out = "";
  for (const ch of line) out += ch === "\t" ? " ".repeat(8 - (out.length % 8)) : ch;
  return out;
};

export async function textPdf(file: {
  name: string;
  text: string;
  original: Uint8Array;
  mediaType: string;
  date: Date;
}): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setCreationDate(file.date);
  doc.setModificationDate(file.date);
  doc.setTitle(printable(file.name));
  doc.setProducer("OllieFMS");
  doc.setCreator("OllieFMS");
  const font = await doc.embedFont(StandardFonts.Courier);
  const name = plain(file.name);
  const footer = `${name.length > 50 ? `${name.slice(0, 47)}...` : name}  -  made from a text file, attached  -  page `;
  const lines = file.text
    .split(/\r\n|[\n\r\f\v\u0085\u2028\u2029]/)
    .flatMap((l) => wrap(plain(expandTabs(l))));
  while (lines.length > 1 && !lines.at(-1)) lines.pop();
  for (let start = 0; start < lines.length; start += LINES) {
    const page: PDFPage = doc.addPage([PAGE.width, PAGE.height]);
    lines.slice(start, start + LINES).forEach((l, i) => {
      if (!l) return;
      page.drawText(l, {
        x: PAGE.margin,
        y: PAGE.height - PAGE.margin - SIZE - i * LEADING,
        size: SIZE,
        font,
        color: rgb(0.1, 0.1, 0.12),
      });
    });
    page.drawText(`${footer}${start / LINES + 1}`, {
      x: PAGE.margin,
      y: PAGE.margin / 2,
      size: 7,
      font,
      color: rgb(0.42, 0.42, 0.46),
    });
  }
  await doc.attach(file.original, file.name, {
    mimeType: file.mediaType,
    creationDate: file.date,
    modificationDate: file.date,
  });
  return doc.save({ useObjectStreams: true });
}
