import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { Carrier } from "../customers/fields.js";
import { COMPLIANCE_KINDS, documentAccess } from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { servePage } from "../documents/routes.js";
import { caller, idOf } from "../fleet/http.js";
import { problemResponse } from "../http/fields.js";
import { notFound, Problem } from "../http/problems.js";
import { ownEquipment } from "../maintenance/defects.js";
import { classifyRoute } from "../policy/credentials.js";
import { assertTabletFeature } from "../policy/devices.js";
import { HOLDER_KINDS } from "./catalog.js";
import { permitBookOf, permitBookPdf } from "./permitBook.js";
import { complianceClock } from "./routes.js";

// The crew's permit book at /v1/me (decision PI13).

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const route = <T extends Parameters<typeof createRoute>[0]>(r: T) =>
  classifyRoute(createRoute({ tags: ["me"], ...r, middleware: [requireScope(SCOPE.meRead)] }), {
    kind: "scoped",
    scopes: [SCOPE.meRead],
  });

const Holder = z.object({ kind: z.enum(HOLDER_KINDS), id: z.string().nullable(), label: z.string() });
const Document = z.object({ id: z.string(), type: z.string(), pages: z.number().int() });
const Book = z
  .object({
    lease: z
      .object({
        id: z.string(),
        number: z.string().nullable(),
        startsOn: z.string(),
        endsOn: z.string().nullable(),
        carrier: Carrier,
        documents: z.array(Document).openapi({
          description: "The statement of lease, and the agreement when the office lets the crew see it",
        }),
      })
      .nullable()
      .openapi({ description: "The carrier your truck is leased to and runs under now; null: none" }),
    truck: z.object({ id: z.string(), unitNumber: z.string() }).nullable(),
    trailers: z.array(z.object({ id: z.string(), unitNumber: z.string() })),
    drivers: z.array(z.object({ id: z.string(), name: z.string() })),
    items: z.array(
      z.object({
        id: z.string(),
        kind: z.enum(COMPLIANCE_KINDS),
        type: z.string(),
        label: z.string(),
        number: z.string().nullable(),
        issuer: z.string().nullable(),
        jurisdictions: z.array(z.string()),
        holder: Holder,
        tripId: z.string().nullable(),
        validFrom: z.string().nullable(),
        expiresOn: z.string().nullable(),
        status: z.string(),
        documents: z.array(Document),
      }),
    ),
    missing: z
      .array(
        z.object({
          kind: z.enum([...COMPLIANCE_KINDS, "lease"]),
          type: z.string(),
          label: z.string(),
          holder: Holder,
        }),
      )
      .openapi({
        description:
          "Papers an inspection asks for that are not on file: cab card, IFTA licence, auto liability, and " +
          "for a truck leased to a carrier the lease or a statement of it",
      }),
  })
  .openapi("PermitBook");

const switchedOff = problemResponse(
  "A truck's tablet whose company switched the permit book off (tablet-feature-off)",
);

const bookRoute = route({
  method: "get",
  path: "/v1/me/permit-book",
  operationId: "me.permitBook",
  summary: "The papers to carry in your cab",
  description:
    "For a driver, the truck they are seated in, its trailers, themselves, the company and the carrier the " +
    "truck is leased to; for a truck device, its truck and crew. Where that carrier and the company hold the same " +
    "permit or filing, the carrier's is shown. Permits, filings and insurance marked carryInCab that have not run out, the permits " +
    "for the truck's open trips, and what is missing. Insurance shows no limits or premium.",
  responses: {
    200: { description: "Your permit book", content: json(Book) },
    403: switchedOff,
  },
});

const pdfRoute = route({
  method: "get",
  path: "/v1/me/permit-book/pdf",
  operationId: "me.permitBookPdf",
  summary: "Your permit book as one PDF",
  description:
    "A cover page listing every paper, then the papers' documents, for showing at an inspection or printing. " +
    "Each page printed is written to the document access log.",
  responses: {
    200: {
      description: "The PDF",
      content: { "application/pdf": { schema: z.string().openapi({ format: "binary" }) } },
    },
    403: switchedOff,
    503: problemResponse("A page could not be read from the document store (store-unavailable)"),
  },
});

const pageRoute = route({
  method: "get",
  path: "/v1/me/permit-book/documents/{id}/pages/{page}",
  operationId: "me.permitBookPage",
  summary: "One page of a paper in your permit book",
  description:
    "The bytes of a page of a document your permit book lists now, to keep for when there is no signal. The " +
    "ETag is the page's SHA-256 and never changes; If-None-Match answers 304. Written to the document access log.",
  request: { params: z.object({ id: z.string(), page: z.coerce.number().int().min(1) }) },
  responses: {
    200: { description: "The page's bytes" },
    304: { description: "Not modified" },
    403: switchedOff,
    404: problemResponse("Not a page of a document in your permit book (not-found)"),
    503: problemResponse("The document store did not answer (store-unavailable)"),
  },
});

export function mountPermitBookRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps, blobs: BlobStore) {
  const bookOf = async (c: Parameters<Parameters<typeof app.openapi>[1]>[0]) => {
    const p = caller(c);
    assertTabletFeature(p, "permitBook");
    return deps.db.transaction(async (tx) =>
      permitBookOf(tx, p, await ownEquipment(tx, p), await complianceClock(tx)),
    );
  };

  app.openapi(bookRoute, async (c) => c.json((await bookOf(c)).book as z.infer<typeof Book>, 200));

  app.openapi(pageRoute, async (c) => {
    const { id: given, page } = c.req.valid("param");
    const id = idOf(given);
    // Only what the book holds now, whatever else of the caller's own it is.
    const pages = (await bookOf(c)).pages.filter((pg) => pg.documentId === id);
    if (id === null || !pages.length) throw notFound("Document not found");
    return servePage(
      c,
      deps.db,
      blobs,
      { id, pages: pages.map((pg) => ({ ...pg, filename: null })), links: [] },
      page,
      {
        principalId: caller(c).principalId,
        via: "permit_book",
      },
    );
  });

  app.openapi(pdfRoute, async (c) => {
    const p = caller(c);
    const { book, pages } = await bookOf(c);
    let out: Awaited<ReturnType<typeof permitBookPdf>>;
    try {
      out = await permitBookPdf(deps.db, blobs, book, pages, new Date());
    } catch (err) {
      console.warn(`permit book: ${(err as Error).message}`);
      throw new Problem(
        503,
        "store-unavailable",
        "Service Unavailable",
        "A page of the permit book could not be read",
      );
    }
    if (out.printed.length) {
      await deps.db.insert(documentAccess).values(
        out.printed.map((pg) => ({
          documentId: pg.documentId,
          page: pg.position,
          principalId: p.principalId,
          via: "permit_book" as const,
        })),
      );
    }
    const name = book.truck
      ? `permit-book-${book.truck.unitNumber.replace(/[^A-Za-z0-9-]/g, "")}.pdf`
      : "permit-book.pdf";
    return c.body(out.pdf as Uint8Array<ArrayBuffer>, 200, {
      "content-type": "application/pdf",
      "content-length": String(out.pdf.byteLength),
      "content-disposition": `inline; filename="${name}"`,
      "cache-control": "no-store",
    });
  });
}
