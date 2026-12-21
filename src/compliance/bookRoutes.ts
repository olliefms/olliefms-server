import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { COMPLIANCE_KINDS, documentAccess } from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { caller } from "../fleet/http.js";
import { problemResponse } from "../http/fields.js";
import { Problem } from "../http/problems.js";
import { ownEquipment } from "../maintenance/defects.js";
import { classifyRoute } from "../policy/credentials.js";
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
const Book = z
  .object({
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
        documents: z.array(z.object({ id: z.string(), type: z.string(), pages: z.number().int() })),
      }),
    ),
    missing: z
      .array(
        z.object({ kind: z.enum(COMPLIANCE_KINDS), type: z.string(), label: z.string(), holder: Holder }),
      )
      .openapi({
        description:
          "Papers an inspection asks for that are not on file: cab card, IFTA licence, auto liability",
      }),
  })
  .openapi("PermitBook");

const bookRoute = route({
  method: "get",
  path: "/v1/me/permit-book",
  operationId: "me.permitBook",
  summary: "The papers to carry in your cab",
  description:
    "For a driver, the truck they are seated in, its trailers, themselves and the company; for a truck device, " +
    "its truck and crew. Permits, filings and insurance marked carryInCab that have not run out, the permits " +
    "for the truck's open trips, and what is missing. Insurance shows no limits or premium.",
  responses: { 200: { description: "Your permit book", content: json(Book) } },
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
    503: problemResponse("A page could not be read from the document store (store-unavailable)"),
  },
});

export function mountPermitBookRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps, blobs: BlobStore) {
  const bookOf = async (c: Parameters<Parameters<typeof app.openapi>[1]>[0]) => {
    const p = caller(c);
    return deps.db.transaction(async (tx) =>
      permitBookOf(tx, p, await ownEquipment(tx, p), await complianceClock(tx)),
    );
  };

  app.openapi(bookRoute, async (c) => c.json((await bookOf(c)).book as z.infer<typeof Book>, 200));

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
