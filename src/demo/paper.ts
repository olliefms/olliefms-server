import { PDFDocument, StandardFonts } from "pdf-lib";

// The one page behind every made-up receipt and proof of delivery.
export async function samplePdf(now: Date): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setCreationDate(now);
  pdf.setTitle("Sample document");
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText("Sample document", { x: 60, y: 700, size: 24, font });
  page.drawText("Made up for a demo. Not a real document.", { x: 60, y: 670, size: 12, font });
  return pdf.save();
}
