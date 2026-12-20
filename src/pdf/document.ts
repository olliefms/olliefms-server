import { PDFDocument, type PDFFont, type PDFImage, type PDFPage, rgb, StandardFonts } from "pdf-lib";

// A small page writer over pdf-lib for the server's own documents: invoices
// (decision IV2) and settlement statements (ST15). Pure JavaScript, no
// browser. Letter size, Helvetica; text outside Latin-1 prints as "?".

export const PAGE = { width: 612, height: 792, margin: 48 } as const;

export type Column = { label: string; width: number; align?: "left" | "right" };

export type Brand = { name: string; logo: { bytes: Uint8Array; mediaType: string } | null };

const INK = rgb(0.1, 0.1, 0.12);
const MUTED = rgb(0.42, 0.42, 0.46);
const RULE = rgb(0.82, 0.82, 0.85);

// Helvetica's encoding (WinAnsi) takes Latin-1 and a few more; the rest is "?".
export function printable(text: string): string {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\u0020-\u007e\u00a0-\u00ff]/g, "?");
}

export const money = (amount: number) =>
  `${amount < 0 ? "-" : ""}$${Math.abs(amount).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

export class PdfWriter {
  private page!: PDFPage;
  private y = 0;
  private pageCount = 0;

  private constructor(
    readonly doc: PDFDocument,
    private readonly font: PDFFont,
    private readonly bold: PDFFont,
    private readonly footer: string,
  ) {
    this.newPage();
  }

  // `date` is the document's creation date: fixed by the caller (an
  // invoice's issue time), so the same content always gives the same bytes.
  static async open(title: string, footer: string, date: Date): Promise<PdfWriter> {
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.setCreationDate(date);
    doc.setModificationDate(date);
    doc.setTitle(printable(title));
    doc.setProducer("OllieFMS");
    doc.setCreator("OllieFMS");
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    return new PdfWriter(doc, font, bold, printable(footer));
  }

  private newPage() {
    this.page = this.doc.addPage([PAGE.width, PAGE.height]);
    this.pageCount += 1;
    this.y = PAGE.height - PAGE.margin;
    this.page.drawText(`${this.footer}  -  page ${this.pageCount}`, {
      x: PAGE.margin,
      y: PAGE.margin / 2,
      size: 8,
      font: this.font,
      color: MUTED,
    });
  }

  // Room for `height` more points on this page, or a new page.
  need(height: number) {
    if (this.y - height < PAGE.margin) this.newPage();
  }

  gap(points: number) {
    this.y -= points;
  }

  // The brand's logo (PNG or JPEG; others are left out) and name, top left;
  // `title` and its facts top right.
  async header(brand: Brand, title: string, facts: Array<[string, string]>) {
    let left = PAGE.margin;
    const top = this.y;
    let image: PDFImage | null = null;
    if (brand.logo?.mediaType === "image/png") image = await this.doc.embedPng(brand.logo.bytes);
    else if (brand.logo?.mediaType === "image/jpeg") image = await this.doc.embedJpg(brand.logo.bytes);
    if (image) {
      const scale = Math.min(48 / image.height, 140 / image.width, 1);
      const w = image.width * scale;
      const h = image.height * scale;
      this.page.drawImage(image, { x: left, y: top - h, width: w, height: h });
      left += w + 10;
    }
    this.page.drawText(printable(brand.name), {
      x: left,
      y: top - 18,
      size: 14,
      font: this.bold,
      color: INK,
    });
    const right = PAGE.width - PAGE.margin;
    const t = printable(title);
    this.page.drawText(t, {
      x: right - this.bold.widthOfTextAtSize(t, 18),
      y: top - 18,
      size: 18,
      font: this.bold,
      color: INK,
    });
    let fy = top - 36;
    for (const [label, value] of facts) {
      const line = `${printable(label)}: ${printable(value)}`;
      this.page.drawText(line, {
        x: right - this.font.widthOfTextAtSize(line, 9),
        y: fy,
        size: 9,
        font: this.font,
        color: INK,
      });
      fy -= 13;
    }
    this.y = Math.min(top - 60, fy) - 8;
  }

  // A labelled block of lines (an address).
  block(label: string, lines: string[], x: number = PAGE.margin) {
    let y = this.y;
    this.page.drawText(printable(label).toUpperCase(), { x, y, size: 8, font: this.bold, color: MUTED });
    y -= 13;
    for (const l of lines) {
      this.page.drawText(printable(l), { x, y, size: 10, font: this.font, color: INK });
      y -= 13;
    }
    return y;
  }

  // Two blocks side by side; the cursor moves below the taller.
  blocks(left: [string, string[]], right?: [string, string[]]) {
    const a = this.block(left[0], left[1]);
    const b = right ? this.block(right[0], right[1], PAGE.width / 2) : a;
    this.y = Math.min(a, b) - 10;
  }

  heading(text: string) {
    this.need(28);
    this.page.drawText(printable(text), {
      x: PAGE.margin,
      y: this.y - 12,
      size: 11,
      font: this.bold,
      color: INK,
    });
    this.y -= 20;
  }

  paragraph(text: string, size = 9) {
    const words = printable(text).split(" ");
    const width = PAGE.width - 2 * PAGE.margin;
    let line = "";
    const flush = () => {
      this.need(size + 4);
      this.page.drawText(line, { x: PAGE.margin, y: this.y - size, size, font: this.font, color: INK });
      this.y -= size + 4;
      line = "";
    };
    for (const w of words) {
      const next = line ? `${line} ${w}` : w;
      if (this.font.widthOfTextAtSize(next, size) > width && line) {
        flush();
        line = w;
      } else line = next;
    }
    if (line) flush();
  }

  private fit(text: string, width: number, font: PDFFont, size: number) {
    let t = printable(text);
    if (font.widthOfTextAtSize(t, size) <= width) return t;
    while (t.length > 1 && font.widthOfTextAtSize(`${t}...`, size) > width) t = t.slice(0, -1);
    return `${t}...`;
  }

  private row(columns: Column[], cells: string[], font: PDFFont, color = INK) {
    this.need(16);
    let x = PAGE.margin;
    columns.forEach((c, i) => {
      const text = this.fit(cells[i] ?? "", c.width - 6, font, 9);
      const tx = c.align === "right" ? x + c.width - font.widthOfTextAtSize(text, 9) : x;
      this.page.drawText(text, { x: tx, y: this.y - 10, size: 9, font, color });
      x += c.width;
    });
    this.y -= 15;
  }

  private rule() {
    this.page.drawLine({
      start: { x: PAGE.margin, y: this.y + 2 },
      end: { x: PAGE.width - PAGE.margin, y: this.y + 2 },
      thickness: 0.5,
      color: RULE,
    });
  }

  table(columns: Column[], rows: string[][]) {
    this.row(
      columns,
      columns.map((c) => c.label),
      this.bold,
      MUTED,
    );
    this.rule();
    for (const r of rows) {
      this.row(columns, r, this.font);
    }
    this.rule();
    this.y -= 4;
  }

  // Label and amount pairs, right aligned; the last one bold.
  totals(pairs: Array<[string, string]>) {
    const right = PAGE.width - PAGE.margin;
    pairs.forEach(([label, value], i) => {
      this.need(16);
      const font = i === pairs.length - 1 ? this.bold : this.font;
      const l = printable(label);
      const v = printable(value);
      this.page.drawText(l, { x: right - 220, y: this.y - 10, size: 10, font, color: INK });
      this.page.drawText(v, {
        x: right - font.widthOfTextAtSize(v, 10),
        y: this.y - 10,
        size: 10,
        font,
        color: INK,
      });
      this.y -= 16;
    });
  }

  async bytes(): Promise<Uint8Array> {
    return this.doc.save({ useObjectStreams: true });
  }
}
