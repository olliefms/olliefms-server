import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { desc, eq } from "drizzle-orm";
import type { Context } from "hono";
import { findDevice } from "../core/auth/devices.js";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Db } from "../db/client.js";
import {
  AUDIENCE_KINDS,
  DOCUMENT_ACCESS_VIA,
  DOCUMENT_TYPES,
  documentAccess,
  LINK_KINDS,
  principal,
} from "../db/schema/index.js";
import { authorityFor, caller, IDEMPOTENT, idField, idOf, optionalLine } from "../fleet/http.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { listParamsSchema, page } from "../http/pagination.js";
import { insufficientScope, notFound, Problem } from "../http/problems.js";
import { placeOf, sortedPageSchema, sortParam } from "../http/sorting.js";

// A 400 validation problem, shaped as the default hook's.
const validation = (issues: { path: (string | number | symbol)[]; message: string }[]) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
  });

import { classifyRoute } from "../policy/credentials.js";
import {
  canReadDocument,
  documentListFilter,
  documentReadReach,
  hiddenTypesFor,
  mayArchiveDocument,
  mayCreateDocument,
  mayUpdateDocument,
  presentDocument,
  presentDocuments,
  withheldText,
} from "../policy/documents.js";
import { type AboutKind, NAMING_KINDS } from "./about.js";
import { type BlobStore, sha256Of } from "./blobStore.js";
import { sniffMediaType } from "./sniff.js";
import {
  archiveDocument,
  checkNewDocument,
  createDocument,
  DOCUMENT_SORT_NAMES,
  type DocumentPatch,
  type DocumentRecord,
  findDocument,
  type LinkRef,
  listDocuments,
  type NewPage,
  updateDocument,
} from "./store.js";

// Documents over HTTP: upload one (multipart, one or more pages), list, read,
// change its type, title, notes, expiry, tags and links, archive it, and
// download a page with the caller's bearer or through a short-lived signed
// link (for a phone's viewer, which cannot send a header).

export const MAX_PAGES = 50;
export const DOCUMENT_UPLOAD_PATH = "/v1/documents";
// The multipart envelope around the files.
export const UPLOAD_OVERHEAD_BYTES = 256 * 1024;

const Link = z
  .object({ kind: z.enum(LINK_KINDS), id: idField })
  .strict()
  .openapi("DocumentLink", { description: "A record the document is about" });

const Audience = z
  .object({
    kind: z.enum(AUDIENCE_KINDS),
    id: idField.optional(),
    // Taken back as it was shown: a client may send the list it read.
    name: z.string().max(1_000).nullable().optional().openapi({
      description:
        "Their name or unit number; null for allDrivers and for one the caller may not read. Ignored when sent",
    }),
  })
  .strict()
  .refine((a) => (a.kind === "allDrivers") === (a.id === undefined), {
    message: "allDrivers takes no id; every other kind needs one",
    path: ["id"],
  })
  .openapi("DocumentAudience", {
    description:
      "Drivers who may read it as a resource: allDrivers, one driver, a terminal's drivers, whoever is seated " +
      "in a truck now, or whoever's truck pulls a trailer now",
  });

const About = z
  .object({
    kind: z.enum([...LINK_KINDS, ...NAMING_KINDS] as [AboutKind, ...AboutKind[]]),
    id: z.string(),
    name: z.string().nullable().openapi({
      description: "In words: a load number, a unit number, a person's name, a vendor and its bill",
    }),
    parentId: z
      .string()
      .nullable()
      .openapi({
        description:
          "What it is part of: a stop's load or trip, a bill's vendor, a payment's, carrier statement's or " +
          "factoring notice's customer, a pay adjustment's or safety record's driver, a toll import's account, a " +
          "tip's facility. Null for the rest",
      }),
  })
  .openapi("DocumentAbout", {
    description:
      "A record it is linked to, or one that names it without a link. A factoringNotice's id is the factor's, and " +
      "one scan that is both the notice and the release is there twice, by two names; " +
      "an invoice is one it was sent with",
  });

const tags = z
  .array(singleLine(64))
  .max(50)
  .transform((list) => [...new Set(list.map((t) => t.toLowerCase()))]);

const Page = z
  .object({
    number: z.number().int().openapi({ description: "1 is the first page" }),
    filename: z.string().nullable(),
    mediaType: z.string(),
    size: z.number().int(),
    sha256: z.string().openapi({ description: "The page's bytes; also its ETag" }),
  })
  .openapi("DocumentPage");

const Document = z
  .object({
    id: z.string(),
    type: z.enum(DOCUMENT_TYPES),
    title: z.string().nullable(),
    notes: z.string().nullable(),
    expiresOn: z.string().nullable().openapi({ description: "The last valid day, YYYY-MM-DD" }),
    expired: z.boolean().openapi({ description: "expiresOn is before today (UTC)" }),
    tags: z.array(z.string()),
    pages: z.array(Page),
    links: z.array(Link),
    about: z.array(About).optional().openapi({
      description:
        "Every record it is linked to or named by, as far as the caller may read it. With blobs:read:self, of its links only",
    }),
    aboutHidden: z.number().int().optional().openapi({
      description: "How many records were left out of about because the caller may not read them",
    }),
    audience: z.array(Audience),
    uploadedBy: z.string().nullable().openapi({
      description: "The principal that uploaded it; null on the photo of another driver's tip",
    }),
    uploadedByName: z.string().nullable().optional().openapi({
      description:
        "Their name now, or a tablet's truck's unit number, by the rule of actorName on events: no other scope is needed. Null for others' uploads when the caller is a driver or a truck's tablet",
    }),
    onBehalfOf: z
      .array(z.string())
      .nullable()
      .openapi({ description: "A truck device's upload: the drivers seated then" }),
    archivedAt: z.string().datetime().nullable(),
    archivedBy: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Document");

const Metadata = z
  .object({
    type: z.enum(DOCUMENT_TYPES),
    title: optionalLine(200).optional(),
    notes: multiLine(4_000).nullable().optional(),
    expiresOn: z.string().date().nullable().optional(),
    tags: tags.optional(),
    links: z.array(Link).max(50).optional(),
    audience: z.array(Audience).max(50).optional().openapi({ description: "blobs:write only" }),
  })
  .strict()
  .openapi("DocumentCreate");

const PatchBody = z
  .object({
    type: z.enum(DOCUMENT_TYPES).optional(),
    title: optionalLine(200).optional(),
    notes: multiLine(4_000).nullable().optional(),
    expiresOn: z.string().date().nullable().optional(),
    tags: tags.optional(),
    links: z
      .array(Link)
      .max(50)
      .optional()
      .openapi({ description: "The whole list, replacing the one before" }),
    audience: z
      .array(Audience)
      .max(50)
      .optional()
      .openapi({ description: "The whole list, replacing the one before; blobs:write only" }),
  })
  .strict()
  .openapi("DocumentPatch");

const flag = z.enum(["true", "false"]).transform((v) => v === "true");

const ListQuery = listParamsSchema.extend({
  type: z.enum(DOCUMENT_TYPES).optional(),
  loadId: idField.optional(),
  loadStopId: idField.optional(),
  tripId: idField.optional(),
  tripStopId: idField.optional(),
  driverId: idField.optional(),
  truckId: idField.optional(),
  trailerId: idField.optional(),
  customerId: idField.optional(),
  tag: singleLine(64)
    .transform((t) => t.toLowerCase())
    .optional(),
  q: singleLine(200).optional().openapi({
    description: "Text in the title, the notes, a tag or a page's file name, ignoring case",
  }),
  linked: flag.optional().openapi({
    description:
      "true: only documents some record is linked to or names (a bill, a payment, a pay adjustment, ...); " +
      "false: only those none does. An audience doesn't count. Needs blobs:read",
  }),
  shared: flag.optional().openapi({
    description: "true: only documents with an audience; false: only those without. Needs blobs:read",
  }),
  sort: sortParam(DOCUMENT_SORT_NAMES),
  archived: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional()
    .openapi({ description: "true lists archived documents instead (none for a blobs:read:self caller)" }),
});

const DocId = z.object({ id: z.string() });
const PageParams = z.object({ id: z.string(), page: z.coerce.number().int().min(1).max(MAX_PAGES) });

const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const readScopes = [SCOPE.blobsRead, SCOPE.blobsReadSelf] as const;
const writeScopes = [SCOPE.blobsWrite, SCOPE.blobsWriteSelf] as const;
const missing = problemResponse("No such document, or not one the caller may see (not-found)");

const uploadRoute = classifyRoute(
  createRoute({
    method: "post",
    path: DOCUMENT_UPLOAD_PATH,
    tags: ["documents"],
    operationId: "documents.create",
    summary: "Upload a document",
    description:
      "multipart/form-data: a `metadata` part (JSON, DocumentCreate) and one `page` part per page, in order " +
      `(at most ${MAX_PAGES}). Each page must be a PDF, JPEG, PNG, HEIC, WebP or TIFF, told by its bytes; the ` +
      "whole upload is limited by DOCUMENT_MAX_MB. blobs:write:self uploads a driver's paper types (bol, pod, " +
      "lumper_receipt, scale_ticket, fuel_receipt, toll_receipt, parking_receipt, receipt, photo, other) linked only to its own trips, trip " +
      "stops, or the loads and load stops they carry, or a photo to a tip it left. Money documents need rates:read as well. " +
      IDEMPOTENT,
    middleware: [requireScope(...writeScopes)],
    responses: {
      201: { description: "The document", content: json(Document) },
      400: problemResponse("A bad metadata part, no page, too many pages, or an empty page (validation)"),
      403: problemResponse("A type or link the caller may not use (forbidden)"),
      409: problemResponse("idempotency-in-progress"),
      413: problemResponse("The upload is larger than DOCUMENT_MAX_MB (payload-too-large)"),
      415: problemResponse("A page that is not an accepted file type (unsupported-media-type)"),
      422: problemResponse("A linked record that does not exist (link-unavailable), or idempotency-mismatch"),
    },
  }),
  scoped(...writeScopes),
);

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/documents",
    tags: ["documents"],
    operationId: "documents.list",
    summary: "List documents, oldest first unless sorted",
    description:
      "With blobs:read:self, only the caller's own: those it uploaded and those linked to its trips or the " +
      "loads they carry. Money documents are left out without rates:read. A link filter (loadId, tripId, …) " +
      "matches documents linked to that record itself. linked=false finds what nobody has filed yet; it and shared are a 403 with blobs:read:self only.",
    middleware: [requireScope(...readScopes)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Documents",
        content: json(sortedPageSchema(Document)),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  scoped(...readScopes),
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/documents/{id}",
    tags: ["documents"],
    operationId: "documents.get",
    summary: "Read one document",
    middleware: [requireScope(...readScopes)],
    request: { params: DocId },
    responses: { 200: { description: "The document", content: json(Document) }, 404: missing },
  }),
  scoped(...readScopes),
);

const patchRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/documents/{id}",
    tags: ["documents"],
    operationId: "documents.update",
    summary: "Change a document's type, title, notes, expiry, tags or links",
    description:
      "Changes only the fields named; links replace the whole list. blobs:write:self changes only its own " +
      `upload, for a day after it was made, and keeps it on its own trips. ${IDEMPOTENT}`,
    middleware: [requireScope(...writeScopes)],
    request: { params: DocId, body: { content: json(PatchBody), required: true } },
    responses: {
      200: { description: "The document", content: json(Document) },
      400: problemResponse("A bad field (validation)"),
      404: missing,
      409: problemResponse(
        "An archived document (document-archived), links or a type that take it off a load with a live invoice (document-in-use), or idempotency-in-progress",
      ),
      422: problemResponse("A linked record that does not exist (link-unavailable), or idempotency-mismatch"),
    },
  }),
  scoped(...writeScopes),
);

const archiveRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/documents/{id}",
    tags: ["documents"],
    operationId: "documents.archive",
    summary: "Archive a document",
    description:
      "Archives, never deletes: the document leaves lists (see ?archived=true) and keeps its pages and links. " +
      "blobs:delete archives any document; its uploader archives its own for a day after. Refused while it " +
      "backs a live invoice. Archiving again answers 204.",
    middleware: [requireScope(SCOPE.blobsDelete, ...writeScopes)],
    request: { params: DocId },
    responses: {
      204: { description: "Archived" },
      403: problemResponse("Neither blobs:delete nor the uploader within a day (forbidden)"),
      404: missing,
      409: problemResponse("The document backs a live invoice (document-in-use)"),
    },
  }),
  scoped(SCOPE.blobsDelete, ...writeScopes),
);

const contentRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/documents/{id}/pages/{page}/content",
    tags: ["documents"],
    operationId: "documents.pageContent",
    summary: "Download one page",
    description:
      "The page's bytes, with its media type. The ETag is the page's SHA-256 and never changes, so a client " +
      "may cache it for good; If-None-Match answers 304. An archived document's pages are still served.",
    middleware: [requireScope(...readScopes)],
    request: { params: PageParams },
    responses: {
      200: { description: "The page's bytes" },
      304: { description: "Not modified" },
      404: missing,
      503: problemResponse("The document store did not answer (store-unavailable)"),
    },
  }),
  scoped(...readScopes),
);

const linkRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/documents/{id}/pages/{page}/link",
    tags: ["documents"],
    operationId: "documents.pageLink",
    summary: "Make a short-lived link to one page",
    description:
      "For opening a page where a bearer cannot be sent (a phone's document viewer). The link works for " +
      "DOCUMENT_LINK_TTL_SECONDS (default 300) for anyone who holds it, and for that page only.",
    middleware: [requireScope(...readScopes)],
    request: { params: PageParams },
    responses: {
      200: {
        description: "The link",
        content: json(z.object({ url: z.string().url(), expiresAt: z.string().datetime() })),
      },
      404: missing,
    },
  }),
  scoped(...readScopes),
);

export const SIGNED_PAGE_PATH = "/v1/document-links/{id}/{page}";
const signedRoute = classifyRoute(
  createRoute({
    method: "get",
    path: SIGNED_PAGE_PATH,
    tags: ["documents"],
    operationId: "documents.signedPage",
    summary: "Download one page through a signed link",
    description: "Public: the exp and sig query parameters from POST …/link are the credential.",
    request: {
      params: PageParams,
      query: z.object({
        exp: z.coerce.number().int(),
        by: z.string().regex(/^[0-9a-f-]{36}$/),
        sig: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      }),
    },
    responses: {
      200: { description: "The page's bytes" },
      403: problemResponse("A link that is expired or not genuine (forbidden)"),
      404: missing,
    },
  }),
  { kind: "public" },
);

const Access = z
  .object({
    page: z.number().int(),
    principalId: z.string(),
    via: z.enum(DOCUMENT_ACCESS_VIA).openapi({
      description:
        "link: through a signed link the principal asked for; permit_book: printed in their permit book PDF",
    }),
    accessedAt: z.string().datetime(),
  })
  .openapi("DocumentAccess");

const accessesRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/documents/{id}/accesses",
    tags: ["documents"],
    operationId: "documents.accesses",
    summary: "Who opened a document's pages, newest first",
    description: "Kept for DOCUMENT_ACCESS_LOG_RETENTION_DAYS (default 365). At most the newest 500.",
    middleware: [requireScope(SCOPE.blobsRead)],
    request: { params: DocId },
    responses: {
      200: { description: "Accesses", content: json(z.object({ items: z.array(Access) })) },
      404: missing,
    },
  }),
  scoped(SCOPE.blobsRead),
);

type DocumentBody = z.infer<typeof Document>;

function linkFilter(q: z.infer<typeof ListQuery>): LinkRef | undefined {
  const given: LinkRef[] = [];
  if (q.loadId) given.push({ kind: "load", id: q.loadId });
  if (q.loadStopId) given.push({ kind: "loadStop", id: q.loadStopId });
  if (q.tripId) given.push({ kind: "trip", id: q.tripId });
  if (q.tripStopId) given.push({ kind: "tripStop", id: q.tripStopId });
  if (q.driverId) given.push({ kind: DRIVER_KIND, id: q.driverId });
  if (q.truckId) given.push({ kind: "truck", id: q.truckId });
  if (q.trailerId) given.push({ kind: "trailer", id: q.trailerId });
  if (q.customerId) given.push({ kind: "customer", id: q.customerId });
  if (given.length > 1) throw validation([{ path: ["loadId"], message: "at most one link filter" }]);
  return given[0];
}

// The key signed page links are made with, derived from AUTH_SECRET so that
// rotating the secret ends every outstanding link.
const linkKey = (secret: string) =>
  Buffer.from(hkdfSync("sha256", secret, "olliefms", "document page link v1", 32));
const signatureOf = (key: Buffer, id: string, pageNumber: number, exp: number, by: string) =>
  createHmac("sha256", key).update(`${id}\n${pageNumber}\n${exp}\n${by}`).digest("base64url");

function payloadTooLarge(maxBytes: number) {
  return new Problem(
    413,
    "payload-too-large",
    "Payload Too Large",
    `The upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB (DOCUMENT_MAX_MB)`,
  );
}

async function readUpload(
  c: Context<PrincipalEnv>,
  maxBytes: number,
): Promise<{ metadata: unknown; files: File[] }> {
  const type = c.req.header("content-type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data")) {
    throw new Problem(415, "unsupported-media-type", "Unsupported Media Type", "Send multipart/form-data");
  }
  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw validation([{ path: ["body"], message: "not a readable multipart body" }]);
  }
  const raw = form.get("metadata");
  if (typeof raw !== "string")
    throw validation([{ path: ["metadata"], message: "a JSON metadata part is required" }]);
  let metadata: unknown;
  try {
    metadata = JSON.parse(raw);
  } catch {
    throw validation([{ path: ["metadata"], message: "metadata is not JSON" }]);
  }
  const files = form.getAll("page").filter((f): f is File => typeof f !== "string");
  if (files.length !== form.getAll("page").length)
    throw validation([{ path: ["page"], message: "each page part must be a file" }]);
  if (files.length === 0) throw validation([{ path: ["page"], message: "at least one page is required" }]);
  if (files.length > MAX_PAGES) throw validation([{ path: ["page"], message: `at most ${MAX_PAGES} pages` }]);
  const total = files.reduce((n, f) => n + f.size, 0);
  if (total > maxBytes) throw payloadTooLarge(maxBytes);
  for (const name of form.keys()) {
    if (name !== "metadata" && name !== "page") throw validation([{ path: [name], message: "unknown part" }]);
  }
  return { metadata, files };
}

const cleanFilename = (name: string) => {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base
    .replace(/\p{Cc}/gu, "")
    .trim()
    .slice(0, 200);
  return clean === "" ? null : clean;
};

// RFC 6266: an ASCII fallback, and the real name as UTF-8 in filename*. A
// header value must be Latin-1, so a name like "John’s BOL.pdf" can't go in as is.
export function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `inline; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// The upload's parts, for the OpenAPI document only (src/http/openapiContract.ts):
// declared on the route, the framework would validate the form itself.
export const DOCUMENT_UPLOAD_BODY = {
  required: true,
  content: {
    "multipart/form-data": {
      schema: {
        type: "object",
        properties: {
          metadata: { $ref: "#/components/schemas/DocumentCreate" },
          page: {
            type: "array",
            items: { type: "string", format: "binary" },
            minItems: 1,
            maxItems: MAX_PAGES,
            description: "One part per page, in order",
          },
        },
        required: ["metadata", "page"],
      },
      encoding: { metadata: { contentType: "application/json" } },
    },
  },
} as const;

// One page's bytes, or 304 for a copy the client has. Writes who opened it.
// The caller has checked the reader may.
export async function servePage(
  c: Context<PrincipalEnv>,
  db: Db,
  store: BlobStore,
  row: {
    id: string;
    pages: Pick<DocumentRecord["pages"][number], "position" | "sha256" | "mediaType" | "filename">[];
    links: Pick<DocumentRecord["links"][number], "kind">[];
  },
  pageNumber: number,
  access: { principalId: string; via: (typeof DOCUMENT_ACCESS_VIA)[number] },
) {
  const pg = row.pages.find((p) => p.position === pageNumber);
  if (!pg) throw notFound("Document page not found");
  const etag = `"${pg.sha256}"`;
  const headers = {
    etag,
    "cache-control": "private, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
  };
  if (
    c.req
      .header("if-none-match")
      ?.split(/\s*,\s*/)
      .includes(etag)
  ) {
    return c.body(null, 304, headers);
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await store.get(pg.sha256);
  } catch (err) {
    console.warn(`document store read failed: ${(err as Error).message}`);
    throw new Problem(503, "store-unavailable", "Service Unavailable", "The document store did not answer");
  }
  if (!bytes) {
    console.warn(`document store has no file ${pg.sha256} (page ${pageNumber} of ${row.id})`);
    throw new Problem(
      503,
      "store-unavailable",
      "Service Unavailable",
      "The page's file is missing from the document store",
    );
  }
  await db.insert(documentAccess).values({
    documentId: row.id,
    page: pageNumber,
    principalId: access.principalId,
    via: access.via,
  });
  // The name of a tip's photo may say who took it.
  const shared = row.links.some((l) => l.kind === "facilityTip");
  const filename = (shared ? null : pg.filename) ?? `page-${pageNumber}`;
  return c.body(bytes as Uint8Array<ArrayBuffer>, 200, {
    ...headers,
    "content-type": pg.mediaType,
    "content-length": String(bytes.byteLength),
    "content-disposition": contentDisposition(filename),
  });
}

export function mountDocumentRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps, store: BlobStore) {
  app.openAPIRegistry.register("DocumentCreate", Metadata);
  const cfg = deps.config.documents;
  // Derived on first use: a stub app (openapi.json) has no secret.
  let derived: Buffer | undefined;
  const key = () => {
    derived ??= linkKey(deps.config.authSecret);
    return derived;
  };

  const readable = async (c: Context<PrincipalEnv>, id: string | null) => {
    const p = caller(c);
    const row = id ? await findDocument(deps.db, id) : undefined;
    if (!row || !(await canReadDocument(deps.db, p, row))) throw notFound("Document not found");
    return { p, row };
  };

  app.openapi(uploadRoute, async (c) => {
    const p = caller(c);
    const { metadata, files } = await readUpload(c, cfg.maxBytes);
    const parsed = Metadata.safeParse(metadata);
    if (!parsed.success) {
      throw validation(
        parsed.error.issues.map((i) => ({ path: ["metadata", ...i.path], message: i.message })),
      );
    }
    const input = parsed.data;
    // Every page read and sniffed, and the caller's right to this document
    // checked, before any byte is stored: a refused upload leaves nothing.
    const read: { bytes: Uint8Array; page: NewPage }[] = [];
    for (const [i, file] of files.entries()) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.byteLength === 0) throw validation([{ path: ["page", i], message: "the page is empty" }]);
      const mediaType = sniffMediaType(bytes);
      if (!mediaType) {
        throw new Problem(
          415,
          "unsupported-media-type",
          "Unsupported Media Type",
          `Page ${i + 1} is not a PDF, JPEG, PNG, HEIC, WebP or TIFF`,
        );
      }
      read.push({
        bytes,
        page: {
          sha256: sha256Of(bytes),
          size: bytes.byteLength,
          mediaType,
          filename: cleanFilename(file.name),
        },
      });
    }
    await deps.db.transaction(
      (tx) =>
        checkNewDocument(tx, input, (links) =>
          mayCreateDocument(tx, p, input.type, links, input.audience ?? []),
        ),
      { accessMode: "read only" },
    );
    // Bytes next, outside any transaction; the rows follow, checked again.
    const storeAll = async (onlyMissing: boolean) => {
      for (const { page, bytes } of read) {
        try {
          if (!onlyMissing || !(await store.has(page.sha256))) await store.put(page.sha256, bytes);
        } catch (err) {
          console.warn(`document store write failed: ${(err as Error).message}`);
          throw new Problem(
            503,
            "store-unavailable",
            "Service Unavailable",
            "The document store did not answer",
          );
        }
      }
    };
    await storeAll(false);
    const pages = read.map((r) => r.page);
    const authority = authorityFor(deps, c, p, SCOPE.blobsWriteSelf);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      DOCUMENT_UPLOAD_PATH,
      async (tx, current) => {
        const row = await createDocument(tx, current, input, pages, (links) =>
          mayCreateDocument(tx, current, input.type, links, input.audience ?? []),
        );
        return { status: 201, body: await presentDocument(tx, current, row) };
      },
      authority.config,
      authority.current,
    );
    // A `document purge` may have deleted bytes that were already stored, after
    // they were written above and before the rows committed: write them again.
    // Once the rows are committed no purge deletes them (lockBlob).
    await storeAll(true);
    return c.json(body as DocumentBody, 201);
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const q = c.req.valid("query");
    // Either would tell a driver of a record they don't see: a safety record
    // that names their photo, who else was sent a letter.
    if ((q.linked !== undefined || q.shared !== undefined) && documentReadReach(p).kind !== "all") {
      throw insufficientScope(SCOPE.blobsRead, c.get("scopePrefix"));
    }
    const rows = await listDocuments(deps.db, {
      limit: q.limit,
      offset: q.offset,
      total: q.total,
      type: q.type,
      link: linkFilter(q),
      tag: q.tag,
      q: q.q,
      linked: q.linked,
      shared: q.shared,
      archived: q.archived,
      hiddenTypes: hiddenTypesFor(p),
      own: documentListFilter(deps.db, p, q.archived ?? false),
      withheld: withheldText(p),
      ...placeOf({ cursor: q.cursor, sort: q.sort }),
    });
    const { items, ...more } = page(rows, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: (await presentDocuments(deps.db, p, items)) as DocumentBody[], ...more }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const { p, row } = await readable(c, idOf(c.req.valid("param").id));
    return c.json((await presentDocument(deps.db, p, row)) as DocumentBody, 200);
  });

  app.openapi(patchRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.blobsWriteSelf);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PATCH",
      id === null ? c.req.path : `/v1/documents/${id}`,
      async (tx, current) => {
        const row =
          id === null
            ? undefined
            : await updateDocument(tx, current, id, input as DocumentPatch, async (before, links) => {
                if (before.archivedAt) {
                  if (!(await canReadDocument(tx, current, before, true))) return false;
                  throw new Problem(409, "document-archived", "Conflict", "The document is archived");
                }
                return mayUpdateDocument(
                  tx,
                  current,
                  before,
                  input.type ?? before.type,
                  links,
                  input.audience !== undefined,
                );
              });
        if (!row) throw notFound("Document not found");
        return { status: 200, body: await presentDocument(tx, current, row) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as DocumentBody, 200);
  });

  app.openapi(archiveRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const authority = authorityFor(deps, c, p, SCOPE.blobsWriteSelf);
    await deps.db.transaction(async (tx) => {
      const current = await authority.current(tx);
      const done =
        id === null
          ? undefined
          : await archiveDocument(tx, current, id, async (row) => {
              if (!(await canReadDocument(tx, current, row, true))) return false;
              if (!mayArchiveDocument(current, row)) {
                throw new Problem(
                  403,
                  "forbidden",
                  "Forbidden",
                  "Archiving needs blobs:delete, or the uploader within a day",
                );
              }
              return true;
            });
      if (!done) throw notFound("Document not found");
    }, authority.config);
    return c.body(null, 204);
  });

  app.openapi(contentRoute, async (c) => {
    const params = c.req.valid("param");
    const { p, row } = await readable(c, idOf(params.id));
    return servePage(c, deps.db, store, row, params.page, { principalId: p.principalId, via: "bearer" });
  });

  app.openapi(linkRoute, async (c) => {
    const params = c.req.valid("param");
    const { p, row } = await readable(c, idOf(params.id));
    if (!row.pages.some((pg) => pg.position === params.page)) throw notFound("Document page not found");
    const exp = Math.floor(Date.now() / 1000) + cfg.linkTtlSeconds;
    const sig = signatureOf(key(), row.id, params.page, exp, p.principalId);
    const url = `${deps.config.publicBaseUrl}/v1/document-links/${row.id}/${params.page}?exp=${exp}&by=${p.principalId}&sig=${sig}`;
    return c.json({ url, expiresAt: new Date(exp * 1000).toISOString() }, 200);
  });

  app.openapi(accessesRoute, async (c) => {
    const { row } = await readable(c, idOf(c.req.valid("param").id));
    const rows = await deps.db
      .select()
      .from(documentAccess)
      .where(eq(documentAccess.documentId, row.id))
      .orderBy(desc(documentAccess.accessedAt), desc(documentAccess.id))
      .limit(500);
    return c.json(
      {
        items: rows.map((r) => ({
          page: r.page,
          principalId: r.principalId,
          via: r.via,
          accessedAt: r.accessedAt.toISOString(),
        })),
      },
      200,
    );
  });

  app.openapi(signedRoute, async (c) => {
    const params = c.req.valid("param");
    const { exp, by, sig } = c.req.valid("query");
    const id = idOf(params.id);
    const expected = id ? signatureOf(key(), id, params.page, exp, by) : "";
    const genuine =
      id !== null &&
      expected.length === sig.length &&
      timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
    if (!genuine || exp < Math.floor(Date.now() / 1000) || exp > Math.floor(Date.now() / 1000) + 3600) {
      throw new Problem(403, "forbidden", "Forbidden", "The link is expired or not genuine");
    }
    const row = await findDocument(deps.db, id);
    if (!row) throw notFound("Document not found");
    // Whoever asked for the link must still be able to sign in, and a tablet to
    // read documents: its company may have switched them off since.
    const [asker] = await deps.db
      .select({ status: principal.status, kind: principal.kind })
      .from(principal)
      .where(eq(principal.id, by));
    const may =
      asker?.status === "active" &&
      (asker.kind !== "device" ||
        (await findDevice(deps.db, by))?.scopes.includes(SCOPE.blobsReadSelf) === true);
    if (!may) {
      throw new Problem(403, "forbidden", "Forbidden", "The link is expired or not genuine");
    }
    return servePage(c, deps.db, store, row, params.page, { principalId: by, via: "link" });
  });
}
