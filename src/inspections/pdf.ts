import type { Tx } from "../db/client.js";
import { getBrand } from "../email/brand.js";
import { fleetZone } from "../fleet/common.js";
import { PdfWriter } from "../pdf/document.js";
import type { ReportRecord } from "./store.js";

// A report on paper, for a roadside inspection or an audit (decision IR13; 49
// CFR 390.32(d) wants an electronic record that can be reproduced): what the
// driver signed, the carrier's certification of each defect and the next
// driver's review.

const RESULTS = { ok: "OK", defect: "DEFECT", not_applicable: "Not fitted", not_answered: "Not answered" };
const TITLES = { pre_trip: "Pre-trip inspection", post_trip: "Post-trip inspection" };

export async function reportPdf(db: Pick<Tx, "select">, r: ReportRecord): Promise<Uint8Array> {
  const [brand, zone] = await Promise.all([getBrand(db), fleetZone(db)]);
  const when = (at: Date) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    })
      .format(at)
      .replace(/\u202f/g, " ");
  const signedVia = (viaTablet: boolean) => (viaTablet ? ", on the truck's tablet" : "");
  const title = TITLES[r.kind];
  const w = await PdfWriter.open(title, `${brand.name} - inspection report ${r.id}`, r.createdAt);
  await w.header({ name: brand.name, logo: null }, title, [
    ["Truck", r.truckUnitNumber],
    ["Signed", when(r.inspectedAt)],
    ...(r.odometer === null
      ? []
      : ([["Odometer", r.odometer.toLocaleString("en-US")]] as Array<[string, string]>)),
  ]);
  for (const u of r.units) {
    const plate = u.plate ? ` (plate ${[u.plateState, u.plate].filter(Boolean).join(" ")})` : "";
    w.heading(`${u.truckId ? "Truck" : "Trailer"} ${u.unitNumber}${plate}`);
    w.table(
      [
        { label: "Item", width: 380 },
        { label: "Result", width: 136 },
      ],
      u.items.map((i) => [i.label, RESULTS[i.result]]),
    );
    if (!u.defects.length) w.paragraph("No defects found.");
    u.defects.forEach((d, at) => {
      const { defect } = d;
      w.gap(4);
      w.paragraph(
        `${at + 1}. ${d.itemLabel ? `${d.itemLabel}: ` : ""}${defect.description}` +
          `${d.note && d.note !== defect.description ? ` (${d.note})` : ""}` +
          `${d.unsafe ? " - UNSAFE TO DRIVE" : ""}${d.seenAgain ? " - reported before" : ""}`,
      );
      const by = d.certifiedByName ?? "the carrier";
      w.paragraph(
        !defect.resolvedAt
          ? "Carrier's certification: none yet."
          : defect.resolution === "repaired"
            ? `Carrier's certification: repaired. ${by}, ${when(defect.resolvedAt)}${d.vendor ? `; work by ${d.vendor}` : ""}.`
            : `Carrier's certification: no repair needed (${defect.resolutionNote ?? ""}). ${by}, ${when(defect.resolvedAt)}.`,
      );
    });
    for (const v of u.reviews) {
      w.paragraph(
        `Reviewed by driver ${v.signedName}, ${when(v.reviewedAt)}${signedVia(v.viaTablet)}` +
          `${v.certified ? "" : ", before every defect was certified"}.`,
      );
    }
    w.gap(8);
  }
  if (r.notes) {
    w.heading("Notes");
    w.paragraph(r.notes);
  }
  w.heading("Driver's signature");
  w.paragraph(r.statement);
  const typed = r.signedName === r.driverName ? "" : ` (driver ${r.driverName})`;
  w.paragraph(
    `Signed electronically by ${r.signedName}${typed}, ${when(r.inspectedAt)}${signedVia(r.viaTablet)}.`,
  );
  return w.bytes();
}
