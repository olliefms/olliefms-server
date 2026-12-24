import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, desc, eq } from "drizzle-orm";
import type { Context } from "hono";
import type pg from "pg";
import { drain } from "../accounting/post.js";
import { type AuditDraft, apiActor, recordAudit } from "../cli/audit.js";
import { assertStillHolds, currentAuthority } from "../core/auth/authority.js";
import {
  errorCodeOrName,
  type PrincipalEnv,
  requireScope,
  type SignedIn,
  signInRequired,
} from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Db, Tx } from "../db/client.js";
import { adminAudit, principal } from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { contentDisposition } from "../documents/routes.js";
import { getBrand } from "../email/brand.js";
import { problemResponse } from "../http/fields.js";
import { forbidden, notFound, Problem } from "../http/problems.js";
import { modulesHere } from "../modules/host.js";
import { classifyRoute } from "../policy/credentials.js";
import { EXPORT_PATHS } from "../tenancy/closed.js";
import { DEFAULT_TENANT_ID, requireTenantId, runInTenant } from "../tenancy/context.js";
import { tenantNow } from "../tenancy/service.js";
import { stateOf } from "../tenancy/state.js";
import { bodyOf } from "./body.js";
import { FILE_REF, filesOf, noteAccess, parseRef, partFiles, planParts, refText } from "./files.js";
import { recordFiles } from "./records.js";
import { zipStream } from "./zip.js";

// A company takes all of its records with it (docs/design/closed-companies.md):
// any day, and still when its account is closed (src/tenancy/closed.ts). Three
// reads: what there is to download, the records, and the files in parts. A
// download is made while it is sent, so no copy of the company's records is
// left lying anywhere, and it writes an admin_audit row, which the first of the
// three shows. What modules keep in their own tables is not in it.

const Download = z.object({
  at: z.string().datetime(),
  part: z.enum(["records", "files"]),
  files: z.number().int().nullable(),
  by: z.object({ id: z.string(), name: z.string().nullable() }),
});

const ExportPlan = z
  .object({
    records: z.object({
      url: z.string().openapi({
        description:
          "GET it with the same credential: a ZIP with a spreadsheet and a data file per kind of record",
      }),
      filename: z.string(),
    }),
    files: z
      .array(
        z.object({
          url: z.string(),
          filename: z.string(),
          files: z.number().int(),
          bytes: z.number().int().openapi({ description: "Of the files; the ZIP is a little larger" }),
        }),
      )
      .openapi({
        description:
          "The files of documents, invoice PDFs, customer statements and factoring schedules, in ZIPs of up to " +
          "about 250 MB each. A part that failed can be downloaded again",
      }),
    totals: z.object({ files: z.number().int(), bytes: z.number().int() }),
    downloads: z.array(Download).openapi({ description: "The last 20 downloads, newest first" }),
  })
  .openapi("CompanyExport");

const scoped = { kind: "scoped", scopes: [SCOPE.companyExport] } as const;
const zipFile = (description: string) => ({
  description,
  content: { "application/zip": { schema: z.string().openapi({ format: "binary" }) } },
});
const busy = problemResponse("Too many exports are being downloaded (export-busy)");

const planRoute = classifyRoute(
  createRoute({
    method: "get",
    path: EXPORT_PATHS.plan,
    tags: ["export"],
    operationId: "export.get",
    summary: "What there is to download of the company's records and files",
    description:
      "Everything the company has on this server, to keep or to take elsewhere. Works in a closed company too.",
    middleware: [requireScope(SCOPE.companyExport)],
    responses: {
      200: { description: "The downloads", content: { "application/json": { schema: ExportPlan } } },
    },
  }),
  scoped,
);
const recordsRoute = classifyRoute(
  createRoute({
    method: "get",
    path: EXPORT_PATHS.records,
    tags: ["export"],
    operationId: "export.records",
    summary: "Every record of the company, as a ZIP",
    description:
      "spreadsheets/ holds a CSV file per kind of record, data/ the same as JSON lines with every value exact, " +
      "README.txt explains them and manifest.json counts them. Passwords, keys and secret links are left out. " +
      "All of it is as of one moment. One at a time per company, for an hour at most. Audited.",
    middleware: [requireScope(SCOPE.companyExport)],
    responses: { 200: zipFile("The records"), 429: busy },
  }),
  scoped,
);
const ref = z.string().regex(FILE_REF);
const filesRoute = classifyRoute(
  createRoute({
    method: "get",
    path: EXPORT_PATHS.files,
    tags: ["export"],
    operationId: "export.files",
    summary: "One part of the company's files, as a ZIP",
    description:
      "Use the urls export.get gives, and get them again if files were added since. An index in the ZIP says which record each file is about. Audited, and " +
      "every document page in it is noted in that document's access log.",
    middleware: [requireScope(SCOPE.companyExport)],
    request: { query: z.object({ from: ref, through: ref }) },
    responses: {
      200: zipFile("The files"),
      400: problemResponse("A bad range (validation)"),
      404: problemResponse("No files in that range"),
      429: busy,
    },
  }),
  scoped,
);

// How many run at once on this instance: each records download holds one of the
// ten database connections, and each part a file in memory.
const LIMITS = { records: { company: 1, all: 2 }, files: { company: 3, all: 12 } } as const;
type Kind = keyof typeof LIMITS;

export function exportSlots() {
  const running = { records: new Map<string, number>(), files: new Map<string, number>() };
  return (kind: Kind, company: string): (() => void) => {
    const of = running[kind];
    const mine = of.get(company) ?? 0;
    const all = [...of.values()].reduce((a, b) => a + b, 0);
    if (mine >= LIMITS[kind].company || all >= LIMITS[kind].all) {
      throw new Problem(
        429,
        "export-busy",
        "Export Busy",
        "Another download of these records is running. Try again when it has ended",
        {},
        { "retry-after": "30" },
      );
    }
    of.set(company, mine + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = (of.get(company) ?? 1) - 1;
      if (left > 0) of.set(company, left);
      else of.delete(company);
    };
  };
}

// A person or a program that holds the scope, never a truck's tablet.
const caller = (c: Context<PrincipalEnv>): SignedIn => {
  const p = c.get("principal");
  if (p.kind === "anonymous") throw signInRequired(c);
  if (p.kind === "device") throw forbidden("A device credential cannot export the company's records");
  return p;
};

// A pool connection for as long as the download runs, in one read-only
// snapshot. bodyOf ends it when the client stops reading; the timeouts are
// for when this process can't.
async function snapshot(db: Db): Promise<pg.PoolClient> {
  const client = await (db as unknown as { $client: pg.Pool }).$client.connect();
  try {
    await client.query("begin isolation level repeatable read read only");
    await client.query("set local idle_in_transaction_session_timeout = '3min'");
    await client.query("set local statement_timeout = '10min'");
    // Every row is read, so the cheapest plan is the one for all of them.
    await client.query("set local cursor_tuple_fraction = 1");
    await client.query("set local timezone = 'UTC'");
    // The snapshot is taken by the first query that reads.
    await client.query("select 1 from tenant limit 1");
    return client;
  } catch (err) {
    client.release(true);
    throw err;
  }
}

const HEADERS = {
  "content-type": "application/zip",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};
const attachment = (name: string) => contentDisposition(name).replace(/^inline/, "attachment");
const slugOf = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .toLowerCase() || "company";
const dayOf = (at: Date) => at.toISOString().slice(0, 10);

export function mountExportRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps, store: BlobStore) {
  const take = exportSlots();
  const { db } = deps;

  // Judged on what the caller may do now, and on record before a byte is sent.
  const note = (
    c: Context<PrincipalEnv>,
    detail: Record<string, unknown>,
    also?: (tx: Tx) => Promise<void>,
  ) => {
    const p = caller(c);
    const draft: AuditDraft = { target: null, detail: { ...detail, credentialKind: p.kind } };
    return db.transaction(
      async (tx) => {
        assertStillHolds(
          await currentAuthority(tx, deps.builtin, p),
          SCOPE.companyExport,
          c.get("scopePrefix"),
        );
        await also?.(tx);
        await recordAudit(tx, "company export", draft, { result: "ok" }, apiActor(p));
      },
      { isolationLevel: "read committed" },
    );
  };
  // Whoever is cut off, or whose company is locked out, stops receiving it.
  const allowed = (c: Context<PrincipalEnv>) => async () => {
    const id = requireTenantId();
    if (id !== DEFAULT_TENANT_ID) {
      const row = await tenantNow(db, id);
      if (!row || ["suspended", "deleted"].includes(stateOf(row))) return false;
    }
    try {
      await db.transaction(async (tx) =>
        assertStillHolds(
          await currentAuthority(tx, deps.builtin, caller(c)),
          SCOPE.companyExport,
          c.get("scopePrefix"),
        ),
      );
      return true;
    } catch (err) {
      if (err instanceof Problem) return false;
      throw err;
    }
  };
  const failed = (what: string) => (err: unknown) =>
    console.error(`export: the ${what} download broke off: ${errorCodeOrName(err)}`);

  app.openapi(planRoute, async (c) => {
    caller(c);
    const [parts, brand, downloads] = await Promise.all([
      planParts(db),
      getBrand(db),
      db
        .select({
          at: adminAudit.at,
          detail: adminAudit.detail,
          by: adminAudit.actorPrincipalId,
          name: principal.displayName,
          username: principal.username,
        })
        .from(adminAudit)
        .leftJoin(principal, eq(principal.id, adminAudit.actorPrincipalId))
        .where(and(eq(adminAudit.command, "company export"), eq(adminAudit.result, "ok")))
        .orderBy(desc(adminAudit.id))
        .limit(20),
    ]);
    const base = `${slugOf(brand.name)}-${dayOf(new Date())}`;
    return c.json(
      {
        records: { url: EXPORT_PATHS.records, filename: `${base}-records.zip` },
        files: parts.map((part, i) => ({
          url: `${EXPORT_PATHS.files}?from=${refText(part.from)}&through=${refText(part.through)}`,
          filename: `${base}-files-${i + 1}-of-${parts.length}.zip`,
          files: part.files,
          bytes: part.bytes,
        })),
        totals: {
          files: parts.reduce((n, part) => n + part.files, 0),
          bytes: parts.reduce((n, part) => n + part.bytes, 0),
        },
        downloads: downloads.map((d) => ({
          at: d.at.toISOString(),
          part: d.detail.part === "files" ? ("files" as const) : ("records" as const),
          files: typeof d.detail.files === "number" ? d.detail.files : null,
          by: { id: d.by ?? "", name: d.name ?? d.username ?? null },
        })),
      },
      200,
      { "cache-control": "no-store" },
    );
  });

  app.openapi(recordsRoute, async (c) => {
    caller(c);
    // A HEAD runs this handler and reads no body: nothing is taken or noted.
    if (c.req.method === "HEAD") return c.body(null, 200, HEADERS) as never;
    const tenantId = requireTenantId();
    const release = take("records", tenantId);
    let client: pg.PoolClient | undefined;
    try {
      const at = new Date();
      const { name } = await getBrand(db);
      await note(c, { part: "records" });
      // What waits to be posted to the books: no job does it in a closed company.
      // Bounded, so the manifest says what was left.
      await drain(db, 25);
      client = await snapshot(db);
      const held = client;
      const here = modulesHere(deps.modules);
      const entries = recordFiles(held, {
        company: name,
        version: deps.version,
        at,
        modules: here.map((m) => m.def.name),
        hidden: (deps.modules?.modules ?? []).filter((m) => !here.includes(m)).map((m) => m.def.name),
      });
      const body = bodyOf(zipStream(entries, at), {
        run: (fn) => runInTenant(tenantId, fn),
        allowed: allowed(c),
        failed: failed("records"),
        done: (broken) => {
          // A connection left in the middle of the snapshot is closed, not used again.
          if (broken) held.release(true);
          else
            held.query("commit").then(
              () => held.release(),
              () => held.release(true),
            );
          release();
        },
      });
      return c.body(body, 200, {
        ...HEADERS,
        "content-disposition": attachment(`${slugOf(name)}-${dayOf(at)}-records.zip`),
      }) as never;
    } catch (err) {
      client?.release(true);
      release();
      throw err;
    }
  });

  app.openapi(filesRoute, async (c) => {
    const p = caller(c);
    if (c.req.method === "HEAD") return c.body(null, 200, HEADERS) as never;
    const { from, through } = c.req.valid("query");
    const tenantId = requireTenantId();
    const release = take("files", tenantId);
    try {
      const at = new Date();
      const { name } = await getBrand(db);
      const files = await filesOf(db, parseRef(from), parseRef(through));
      if (!files.length) throw notFound("No files in that range");
      const bytes = files.reduce((n, f) => n + f.size, 0);
      await note(c, { part: "files", files: files.length, bytes }, (tx) =>
        noteAccess(tx, files, p.principalId),
      );
      const body = bodyOf(zipStream(partFiles(db, store, files), at), {
        run: (fn) => runInTenant(tenantId, fn),
        allowed: allowed(c),
        failed: failed("files"),
        done: release,
      });
      return c.body(body, 200, {
        ...HEADERS,
        "content-disposition": attachment(`${slugOf(name)}-${dayOf(at)}-files.zip`),
      }) as never;
    } catch (err) {
      release();
      throw err;
    }
  });
}
