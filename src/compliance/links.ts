import { eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { document, documentLink } from "../db/schema/index.js";
import { Problem } from "../http/problems.js";
import type { ComplianceWriter } from "./store.js";

// What compliance records and leases share: how they refuse, and the papers
// linked to them.

export const badInput = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path, message }],
  });
export const unavailable = (path: string, detail: string) =>
  new Problem(422, "link-unavailable", "Unprocessable Content", detail, {
    errors: [{ path, message: detail }],
  });

// Replace the documents of a record or a lease with these: each one the caller
// can read, not archived (the maintenance pattern).
export async function setDocuments(
  tx: Tx,
  w: ComplianceWriter,
  of: { complianceRecordId: string } | { leaseId: string },
  ids: string[],
) {
  const wanted = [...new Set(ids)];
  const current = await tx
    .select({ id: documentLink.id, documentId: documentLink.documentId })
    .from(documentLink)
    .where(
      "leaseId" in of
        ? eq(documentLink.leaseId, of.leaseId)
        : eq(documentLink.complianceRecordId, of.complianceRecordId),
    );
  const have = new Set(current.map((l) => l.documentId));
  const added = wanted.filter((d) => !have.has(d));
  // Only a document newly linked is checked: one linked already may stay.
  for (const docId of added) {
    const [doc] = await tx
      .select({ archivedAt: document.archivedAt })
      .from(document)
      .where(eq(document.id, docId));
    if (!doc || doc.archivedAt !== null || !(await w.mayAttach(tx, docId))) {
      throw unavailable("documentIds", `No document ${docId}`);
    }
  }
  const gone = current.filter((l) => !wanted.includes(l.documentId)).map((l) => l.id);
  if (gone.length) await tx.delete(documentLink).where(inArray(documentLink.id, gone));
  if (added.length) await tx.insert(documentLink).values(added.map((documentId) => ({ documentId, ...of })));
}
