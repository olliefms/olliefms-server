import { and, eq, or, type SQL, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachFilter, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { Tx } from "../db/client.js";
import {
  type DocumentType,
  DRIVER_UPLOAD_TYPES,
  expense,
  facilityTip,
  inspectionDefect,
  inspectionReport,
  inspectionUnit,
  MONEY_DOCUMENT_TYPES,
  maintenanceDefect,
  scaleTicket,
} from "../db/schema/index.js";
import { type About, type AboutKind, type DocumentNames, namesOfDocuments } from "../documents/about.js";
import {
  type AudienceRef,
  DOCUMENT_KIND,
  type DocumentRecord,
  isOwnDocument,
  type LinkRef,
  ownDocuments,
  tripsOfLinks,
} from "../documents/store.js";
import { isToldWho } from "../events/names.js";
import { registerEventVisibility } from "../events/policy.js";
import { mayStillChange, personOf, tellerOf } from "../facilityTips/store.js";
import { OWN_TICKET_WINDOW_MS } from "../scaleTickets/reach.js";
import { fields, internal, present } from "./present.js";

// Who may see and change documents.
// - blobs:read reads every document; blobs:read:self (drivers, truck devices)
//   the caller's own: ones it uploaded, and ones linked to a trip of its own,
//   a load such a trip carries, or an expense of its own, and photos of defects
//   on the truck it is in and the trailers behind it.
// - Money documents (rate confirmation, accessorial, invoice backup) need
//   rates:read as well, whatever the reach: without it they are not there.
// - blobs:write uploads and changes any document; blobs:write:self uploads a
//   driver's paper types to its own trips and expenses (and photos to defects it
//   reported or signed for on an inspection report, or scale tickets it entered), and changes its own upload for a
//   day after.
// - blobs:delete archives any document; an uploader archives its own for a
//   day after (src/documents/store.ts refuses one that backs a live invoice).

export const OWN_EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;

export const documentReadReach = (p: SignedIn) => reachOf(p, SCOPE.blobsRead);
export const documentWriteReach = (p: SignedIn) => reachOf(p, SCOPE.blobsWrite);

export const hiddenTypesFor = (p: SignedIn): readonly DocumentType[] =>
  covers(p.scopes, SCOPE.ratesRead) ? [] : MONEY_DOCUMENT_TYPES;

// The list filter for the caller's read reach: undefined for all.
export function documentReadFilter(db: Pick<Tx, "select">, p: SignedIn): SQL | "none" | undefined {
  return reachFilter<SQL | "none" | undefined>(documentReadReach(p), {
    all: () => undefined,
    nothing: () => "none",
    driver: (driverId) => ownDocuments(db, { driverId, principalId: p.principalId }),
    truck: (truckId) => ownDocuments(db, { truckId, principalId: p.principalId }),
  });
}

// The same for a list. An archived document is gone for a :self caller, in a
// list as by id (canReadDocument), so asking for archived ones gives it none.
export function documentListFilter(
  db: Pick<Tx, "select">,
  p: SignedIn,
  archived: boolean,
): SQL | "none" | undefined {
  if (archived && documentReadReach(p).kind !== "all") return "none";
  return documentReadFilter(db, p);
}

// A tip's photo that someone else took: the caller sees it as a driver does,
// without who took it or what was written about it (presentDocument). The two
// say the same, on a row and in SQL.
const isOthersTipPhoto = (p: SignedIn, row: DocumentRecord) =>
  documentReadReach(p).kind !== "all" &&
  row.uploadedBy !== p.principalId &&
  row.links.some((l) => l.kind === "facilityTip");
export const withheldText = (p: SignedIn): SQL | undefined =>
  documentReadReach(p).kind === "all"
    ? undefined
    : sql`("document"."uploaded_by" <> ${p.principalId} and exists (select 1 from document_link t
        where t.document_id = "document"."id" and t.facility_tip_id is not null))`;

export async function canReadDocument(
  db: Pick<Tx, "select">,
  p: SignedIn,
  row: DocumentRecord,
  // True where an archived document still counts (archiving again, or the
  // 409 a change to it answers).
  evenArchived = false,
): Promise<boolean> {
  if (hiddenTypesFor(p).includes(row.type)) return false;
  const filter = documentReadFilter(db, p);
  if (filter === "none") return false;
  if (filter === undefined) return true;
  // An archived document is gone for a :self caller; the office still reads it.
  if (row.archivedAt && !evenArchived) return false;
  return isOwnDocument(db, row.id, filter);
}

// Whether an inspection report the caller signed lists the defect.
async function signedFor(db: Pick<Tx, "select">, p: SignedIn, defectId: string): Promise<boolean> {
  const driverId = p.kind === "device" ? null : p.driverProfileId;
  const [row] = await db
    .select({ id: inspectionReport.id })
    .from(inspectionDefect)
    .innerJoin(inspectionUnit, eq(inspectionUnit.id, inspectionDefect.unitId))
    .innerJoin(inspectionReport, eq(inspectionReport.id, inspectionUnit.reportId))
    .where(
      and(
        eq(inspectionDefect.defectId, defectId),
        or(
          eq(inspectionReport.signedBy, p.principalId),
          driverId ? eq(inspectionReport.driverId, driverId) : undefined,
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

// Every link reaches a trip of the caller's own, and there is at least one.
// before: the links the document has already.
async function linksAreOwn(
  db: Pick<Tx, "select">,
  p: SignedIn,
  links: LinkRef[],
  before: LinkRef[] = [],
): Promise<boolean> {
  if (links.length === 0) return false;
  const reach = documentWriteReach(p);
  for (const link of links) {
    // A receipt for an expense of the caller's own (a driver, not a device).
    if (link.kind === "expense") {
      const [row] = await db
        .select({ driverId: expense.driverId })
        .from(expense)
        .where(eq(expense.id, link.id));
      if (!row || !inReach(reach, { driverProfileIds: [row.driverId], truckId: null })) return false;
      continue;
    }
    // A photo of a defect the caller reported (MA6), or that is on an
    // inspection report they signed, on the truck's tablet too.
    if (link.kind === "defect") {
      const [row] = await db
        .select({ reportedBy: maintenanceDefect.reportedBy })
        .from(maintenanceDefect)
        .where(eq(maintenanceDefect.id, link.id));
      if (!row) return false;
      if (row.reportedBy !== p.principalId && !(await signedFor(db, p, link.id))) return false;
      continue;
    }
    // The photo of a scale ticket the caller entered (SC13), added while it may correct it.
    if (link.kind === "scaleTicket") {
      const [row] = await db
        .select({
          createdBy: scaleTicket.createdBy,
          createdAt: scaleTicket.createdAt,
          voidedAt: scaleTicket.voidedAt,
        })
        .from(scaleTicket)
        .where(eq(scaleTicket.id, link.id));
      if (!row || row.createdBy !== p.principalId) return false;
      if (before.some((l) => l.kind === link.kind && l.id === link.id)) continue;
      if (row.voidedAt || Date.now() - row.createdAt.getTime() > OWN_TICKET_WINDOW_MS) return false;
      continue;
    }
    // The photo of a tip the caller left, while it may still change it.
    if (link.kind === "facilityTip") {
      const [row] = await db.select().from(facilityTip).where(eq(facilityTip.id, link.id));
      const { person } = await tellerOf(db, p);
      if (!row || personOf(row) !== person) return false;
      if (before.some((l) => l.kind === link.kind && l.id === link.id)) continue;
      if (!mayStillChange(row, person)) return false;
      continue;
    }
    if (!["trip", "tripStop", "load", "loadStop"].includes(link.kind)) return false;
    const crews = await tripsOfLinks(db, [link]);
    const mine = crews.some((t) =>
      inReach(reach, { driverProfileIds: [t.driverId, t.coDriverId], truckId: t.truckId }),
    );
    if (!mine) return false;
  }
  return true;
}

// Whether the caller may create a document of this type with these links.
// An audience (driver resources) is set only with blobs:write.
export async function mayCreateDocument(
  db: Pick<Tx, "select">,
  p: SignedIn,
  type: DocumentType,
  links: LinkRef[],
  audience: AudienceRef[] = [],
): Promise<boolean> {
  const reach = documentWriteReach(p);
  if (reach.kind === "all") return !hiddenTypesFor(p).includes(type);
  if (reach.kind === "none" || audience.length > 0) return false;
  if (!DRIVER_UPLOAD_TYPES.includes(type)) return false;
  // Other drivers see what goes with a tip, so only a photo does.
  if (type !== "photo" && links.some((l) => l.kind === "facilityTip")) return false;
  return linksAreOwn(db, p, links);
}

const ownRecent = (p: SignedIn, row: DocumentRecord, now: Date) =>
  row.uploadedBy === p.principalId && now.getTime() - row.createdAt.getTime() <= OWN_EDIT_WINDOW_MS;

export async function mayUpdateDocument(
  db: Pick<Tx, "select">,
  p: SignedIn,
  before: DocumentRecord,
  type: DocumentType,
  links: LinkRef[],
  audienceChanged = false,
  now = new Date(),
): Promise<boolean> {
  if (!(await canReadDocument(db, p, before))) return false;
  const reach = documentWriteReach(p);
  if (reach.kind === "all") return !hiddenTypesFor(p).includes(type);
  if (reach.kind === "none" || audienceChanged || !ownRecent(p, before, now)) return false;
  if (!DRIVER_UPLOAD_TYPES.includes(type)) return false;
  if (type !== "photo" && links.some((l) => l.kind === "facilityTip")) return false;
  return linksAreOwn(db, p, links, before.links);
}

// Whether the caller may archive the document; false is answered as 404 when
// it cannot read it, 403 otherwise (the route decides).
export function mayArchiveDocument(p: SignedIn, row: DocumentRecord, now = new Date()): boolean {
  if (hasScope(p.scopes, SCOPE.blobsDelete)) return true;
  return documentWriteReach(p).kind !== "none" && ownRecent(p, row, now);
}

export type DocumentPageView = {
  number: number;
  filename: string | null;
  mediaType: string;
  size: number;
  sha256: string;
};

export type AboutView = { kind: AboutKind; id: string; name: string | null; parentId: string | null };

export type DocumentView = {
  id: string;
  type: DocumentType;
  title: string | null;
  notes: string | null;
  expiresOn: string | null;
  expired: boolean;
  tags: string[];
  pages: DocumentPageView[];
  links: LinkRef[];
  about: AboutView[];
  aboutHidden: number;
  audience: Array<AudienceRef & { name: string | null }>;
  uploadedBy: string | null;
  uploadedByName: string | null;
  onBehalfOf: string[] | null;
  archivedAt: string | null;
  archivedBy: string | null;
  createdAt: string;
  updatedAt: string;
};

const SHOWN = fields<DocumentView>()(
  "id",
  "type",
  "title",
  "notes",
  "expiresOn",
  "expired",
  "tags",
  "pages",
  "links",
  "about",
  "aboutHidden",
  "audience",
  "uploadedBy",
  "uploadedByName",
  "onBehalfOf",
  "archivedAt",
  "archivedBy",
  "createdAt",
  "updatedAt",
);

const today = (now: Date) => now.toISOString().slice(0, 10);

// Which scope reads each kind of record, and so is told its name; own: the
// scope that is told of the caller's own.
const READ_BY: Record<AboutKind | "facility" | "terminal", { all: Scope; own?: Scope }> = {
  load: { all: SCOPE.loadsRead, own: SCOPE.loadsReadSelf },
  loadStop: { all: SCOPE.loadsRead, own: SCOPE.loadsReadSelf },
  trip: { all: SCOPE.tripsRead, own: SCOPE.tripsReadSelf },
  tripStop: { all: SCOPE.tripsRead, own: SCOPE.tripsReadSelf },
  driver: { all: SCOPE.driversRead },
  truck: { all: SCOPE.assetsRead },
  trailer: { all: SCOPE.assetsRead },
  customer: { all: SCOPE.customersRead },
  expense: { all: SCOPE.expensesRead, own: SCOPE.expensesReadSelf },
  maintenance: { all: SCOPE.maintenanceRead },
  defect: { all: SCOPE.maintenanceRead },
  complianceRecord: { all: SCOPE.complianceRead },
  scaleTicket: { all: SCOPE.scaleTicketsRead, own: SCOPE.scaleTicketsReadSelf },
  facilityTip: { all: SCOPE.facilitiesRead },
  // A lease says who its carrier is to whoever reads it (src/policy/leases.ts).
  lease: { all: SCOPE.complianceRead },
  bill: { all: SCOPE.accountingRead },
  carrierStatement: { all: SCOPE.revenueSettlementsRead },
  payment: { all: SCOPE.revenueSettlementsRead },
  payAdjustment: { all: SCOPE.driverSettlementsRead },
  safetyRecord: { all: SCOPE.complianceRead },
  factoringNotice: { all: SCOPE.revenueSettlementsRead },
  tollImport: { all: SCOPE.expensesRead },
  invoice: { all: SCOPE.loadsRead },
  facility: { all: SCOPE.facilitiesRead },
  terminal: { all: SCOPE.terminalsRead },
};
const isTold = (p: SignedIn, kind: keyof typeof READ_BY, own = false) => {
  const by = READ_BY[kind];
  return hasScope(p.scopes, by.all) || (own && by.own !== undefined && hasScope(p.scopes, by.own));
};

function aboutViewOf(p: SignedIn, a: About): AboutView {
  // Another record's name in this one's only where that one is told too.
  const parts = [a.of && isTold(p, a.of.kind) ? a.of.name : null, a.name].filter((n) => n !== null);
  return { kind: a.kind, id: a.id, name: parts.join(", ") || null, parentId: a.parentId };
}

function viewOf(p: SignedIn, row: DocumentRecord, names: DocumentNames, now: Date): DocumentView {
  const about = names.about.get(row.id) ?? [];
  const told = about.filter((a) => isTold(p, a.kind, a.own));
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    notes: row.notes,
    expiresOn: row.expiresOn,
    expired: row.expiresOn !== null && row.expiresOn < today(now),
    tags: row.tags,
    pages: row.pages.map((pg) => ({
      number: pg.position,
      filename: pg.filename,
      mediaType: pg.mediaType,
      size: pg.size,
      sha256: pg.sha256,
    })),
    links: row.links,
    about: told.map((a) => aboutViewOf(p, a)),
    aboutHidden: about.length - told.length,
    audience: row.audience.map((a) => ({
      ...a,
      name: (a.kind !== "allDrivers" && isTold(p, a.kind) && names.audience.get(`${a.kind}:${a.id}`)) || null,
    })),
    uploadedBy: row.uploadedBy,
    uploadedByName: (isToldWho(p, row.uploadedBy) && names.people.get(row.uploadedBy)) || null,
    onBehalfOf: row.onBehalfOf,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    archivedBy: row.archivedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// Called only for documents the caller may read: all of each is shown, except
// that a driver is not told who took the photo of a tip, nor what was written about it
// in the office or in its file name.
export async function presentDocuments(
  db: Pick<Tx, "select" | "execute">,
  p: SignedIn,
  rows: DocumentRecord[],
  now = new Date(),
) {
  const own = reachFilter<Parameters<typeof namesOfDocuments>[2]>(documentReadReach(p), {
    all: () => undefined,
    nothing: () => "nobody",
    driver: (driverId) => ({ driverId }),
    truck: (truckId) => ({ truckId }),
  });
  const names = await namesOfDocuments(db, rows, own);
  return rows.map((row) => {
    const view = viewOf(p, row, names, now);
    if (isOthersTipPhoto(p, row)) {
      const hidden = { uploadedBy: null, uploadedByName: null, onBehalfOf: null, title: null, notes: null };
      Object.assign(view, { ...hidden, tags: [] });
      view.pages = view.pages.map((pg) => ({ ...pg, filename: null }));
      view.links = view.links.filter((l) => l.kind === "facilityTip");
      // Nor what else it is about: only that it goes with tips.
      view.about = view.about.filter((a) => a.kind === "facilityTip");
      view.aboutHidden = view.links.length - view.about.length;
    }
    return present(internal(view), SHOWN);
  });
}
export const presentDocument = async (db: Pick<Tx, "select" | "execute">, p: SignedIn, row: DocumentRecord) =>
  (await presentDocuments(db, p, [row]))[0];

// A document's events: blobs:read sees them (money types only with
// rates:read); an own reach sees those of the documents it wrote itself.
registerEventVisibility(DOCUMENT_KIND, (p, e) => {
  if (p.kind === "anonymous") return false;
  const type = (e.payload as { type?: DocumentType } | null)?.type;
  if (type && hiddenTypesFor(p).includes(type)) return false;
  const reach = documentReadReach(p);
  if (reach.kind === "all") return true;
  return reach.kind === "own" && e.actorId === p.principalId;
});
