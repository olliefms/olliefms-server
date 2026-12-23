import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiActor } from "../cli/audit.js";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { V2_RUN_KINDS, V2_RUN_STATUSES } from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { caller as anyCaller, authorityFor, IDEMPOTENT, idField, keyResponses } from "../fleet/http.js";
import { problemResponse } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { forbidden, notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { hasImport } from "./apply.js";
import { queueSweep } from "./jobs.js";
import { customerKey } from "./plan.js";
import { day, V2_TABLES } from "./read.js";
import {
  type Asker,
  listRuns,
  type RunOptions,
  type RunReport,
  type RunSummary,
  reportOf,
  startImport,
  startTrial,
} from "./runs.js";
import {
  dropUpload,
  FILES_MAX_COUNT,
  PART_MAX,
  receivePart,
  startUpload,
  type UploadManifest,
  uploadState,
} from "./uploads.js";

// A company brings its own records in from OllieFMS v2
// (docs/operations/v2-migration.md, "Through the API"): send the export, read a
// trial run's report, import what it showed.

export const V2_IMPORT_PATHS = {
  state: "/v1/imports/v2",
  upload: "/v1/imports/v2/export",
  part: "/v1/imports/v2/parts/{sha256}",
  trials: "/v1/imports/v2/trials",
  confirm: "/v1/imports/v2/trials/{id}/import",
  run: "/v1/imports/v2/runs/{id}",
  report: "/v1/imports/v2/runs/{id}/report",
} as const;
// The list of an export's files, 100,000 at most, outgrows the ordinary limit.
export const V2_MANIFEST_MAX = 16 * 1024 * 1024;

const sha256 = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "must be a SHA-256 in lowercase hex")
  .openapi({ description: "SHA-256 of the bytes, lowercase hex" });
const Part = z.object({ sha256, size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).strict();
const Table = z
  .object({
    rows: z.number().int().min(0),
    sha256: sha256.openapi({ description: "Of the whole table's file, its parts joined" }),
    parts: z.array(Part).max(1000).openapi({ description: "The file cut into pieces, in order" }),
  })
  .strict();
const Manifest = z
  .object({
    format: z.literal("olliefms-v2-export"),
    version: z.literal(1),
    exportedAt: z.string().max(40).optional(),
    tables: z.object(Object.fromEntries(V2_TABLES.map((t) => [t, Table.optional()]))).strict(),
    unknownTables: z.array(z.string().max(200)).max(200).optional(),
    files: z
      .array(Part)
      .max(FILES_MAX_COUNT)
      .nullable()
      .openapi({
        description:
          "v2's uploaded files, each one part. null: leave them behind. One larger than maxPartBytes cannot be " +
          "sent, and the report names it",
      }),
  })
  .strict()
  .openapi("V2ExportManifest");

const Options = z
  .object({
    payFrom: z
      .string()
      .refine((v) => v === "all" || v === "none" || day(v) === v, "must be a date (YYYY-MM-DD), all or none")
      .nullable()
      .default(null)
      .openapi({
        description:
          "Which driver pay v2 never marked as settled is still owed: from this day on, all, or none. A trial " +
          "run may leave it out; an import needs it when there is any",
      }),
    termsDays: z.number().int().min(0).max(365).nullable().default(null).openapi({
      description: "Payment terms for the due dates of imported invoices; 0 when null",
    }),
    customerMap: z
      .array(
        z.object({ from: z.string().trim().min(1).max(500), to: z.string().trim().min(1).max(200) }).strict(),
      )
      .max(5000)
      .default([])
      .refine((l) => new Set(l.map((c) => customerKey(c.from))).size === l.length, "names a customer twice")
      .openapi({ description: "Customers to join or rename: the name in v2, the name to use" }),
    replace: z.boolean().default(false).openapi({ description: "Take an earlier import out first" }),
    discardChanges: z.boolean().default(false).openapi({
      description: "With replace: give up changes made here to imported records since",
    }),
  })
  .strict()
  .refine((o) => o.replace || !o.discardChanges, { path: ["discardChanges"], message: "goes with replace" })
  .openapi("V2ImportOptions");

const Money = z.object({ count: z.number().int(), amount: z.number() });
const severity = z.enum(["check", "changed", "kept_aside"]).openapi({
  description:
    "check: a person should look at it. changed: imported, but not as v2 had it. kept_aside: it has no place " +
    "here and stays with the original record only",
});
const Summary = z.object({
  counts: z.record(z.string(), z.number().int()).openapi({ description: "Records made, by kind" }),
  replaced: z.number().int().openapi({ description: "Rows of the earlier import taken out" }),
  totals: z.array(z.object({ label: z.string(), v2: z.number(), v3: z.number() })).openapi({
    description: "Money added up in v2 and again from what was imported. A difference fails the run",
  }),
  unsettled: Money.openapi({
    description: "Driver pay v2 never marked as settled: payFrom decides about it",
  }),
  unbilled: Money.openapi({
    description: "Loads never marked as billed in v2; they will ask to be invoiced",
  }),
  payDifferences: z
    .number()
    .int()
    .openapi({ description: "Trips still to be paid whose pay works out differently" }),
  issues: z.array(z.object({ severity, code: z.string(), count: z.number().int() })),
  peopleWithoutAccount: z.number().int(),
});
const Run = z
  .object({
    id: z.string(),
    kind: z.enum(V2_RUN_KINDS),
    status: z.enum(V2_RUN_STATUSES),
    options: Options,
    trialId: z.string().nullable().openapi({ description: "An import: the trial run it carries out" }),
    createdAt: z.string().datetime(),
    startedAt: z.string().datetime().nullable(),
    finishedAt: z.string().datetime().nullable(),
    by: z.object({ id: z.string(), name: z.string().nullable() }),
    failure: z
      .object({ reason: z.string(), detail: z.string() })
      .nullable()
      .openapi({ description: "Why it failed. A failed run changed nothing" }),
    summary: Summary.nullable().openapi({ description: "Once it succeeded" }),
  })
  .openapi("V2ImportRun");

const State = z
  .object({
    imported: z.boolean().openapi({ description: "The company holds records from an import" }),
    maxPartBytes: z.number().int(),
    upload: z
      .object({
        exportedAt: z.string().nullable(),
        startedAt: z.string().datetime(),
        deletedAfter: z.string().datetime().openapi({ description: "Unless it is used again before" }),
        parts: z.object({ total: z.number().int(), received: z.number().int() }),
        bytes: z.object({ total: z.number().int(), received: z.number().int() }),
        complete: z.boolean(),
        missing: z.array(z.string()).openapi({ description: "Parts still to send, the first 1,000" }),
      })
      .nullable()
      .openapi({ description: "The export sent. null: none" }),
    runs: z.array(Run).openapi({ description: "The last 20 trial runs and imports, newest first" }),
  })
  .openapi("V2ImportState");

const Unpaid = z.object({ label: z.string(), driver: z.string(), on: z.string(), amount: z.number() });
const Report = z
  .object({
    text: z.string().openapi({ description: "The whole report, to read or to save" }),
    issues: z.array(
      z.object({
        severity,
        code: z.string(),
        what: z.string(),
        record: z.string(),
        v2Id: z.string().nullable(),
      }),
    ),
    unsettled: z.array(Unpaid),
    unbilled: z.array(z.object({ label: z.string(), customer: z.string(), amount: z.number() })),
    payDifferences: z.array(
      z.object({ tripNumber: z.string(), v2: z.number(), v3: z.number().nullable(), why: z.string() }),
    ),
    customers: z.array(z.object({ name: z.string(), loads: z.number().int() })),
    people: z.array(
      z.object({
        kind: z.string(),
        name: z.string(),
        email: z.string().nullable(),
        role: z.string(),
        extraScopes: z.array(z.string()),
        matched: z.boolean().openapi({ description: "Has an account here already, by email address" }),
      }),
    ),
  })
  .openapi("V2ImportReport");

const scoped = { kind: "scoped", scopes: [SCOPE.companyImport] } as const;
const middleware = [requireScope(SCOPE.companyImport)];
const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { "application/json": { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  required: true as const,
  content: { "application/json": { schema } },
});
const busy = problemResponse("A trial run or an import is under way (import-running)");
const tooLarge = problemResponse("More than can be imported this way (payload-too-large)");
const runParams = z.object({ id: idField });
const tags = ["v2-import"];

const stateRoute = classifyRoute(
  createRoute({
    method: "get",
    path: V2_IMPORT_PATHS.state,
    tags,
    operationId: "v2Import.get",
    summary: "How far bringing records in from OllieFMS v2 has come",
    description: "What was received of the export, which parts are missing, and the trial runs and imports.",
    middleware,
    responses: { 200: json(State, "The state") },
  }),
  scoped,
);
const uploadRoute = classifyRoute(
  createRoute({
    method: "put",
    path: V2_IMPORT_PATHS.upload,
    tags,
    operationId: "v2Import.start",
    summary: "Say what an export from OllieFMS v2 holds, before sending it",
    description:
      "olliefms-v2-export send does all of this. Then send each part in missing. The same export again goes on " +
      "where it stopped; another one replaces it, and parts both hold are kept. Records may come to 100 MB, " +
      "files to 20 GB. It is deleted 30 days after its last use.",
    middleware,
    request: { body: body(Manifest) },
    responses: { 200: json(State, "What is still to send"), 409: busy, 413: tooLarge },
  }),
  scoped,
);
const partRoute = classifyRoute(
  createRoute({
    method: "put",
    path: V2_IMPORT_PATHS.part,
    tags,
    operationId: "v2Import.sendPart",
    summary: "Send one part of the export",
    description:
      "The body is the part's bytes, as application/octet-stream. In any order, a few at a time; one already " +
      "received is taken as it is.",
    middleware,
    request: { params: z.object({ sha256 }) },
    responses: {
      204: { description: "Received" },
      400: problemResponse("Not the bytes the hash and size were given for (validation)"),
      404: problemResponse("The export being sent has no such part"),
      409: problemResponse("Another export was sent meanwhile"),
      413: problemResponse("Larger than maxPartBytes (payload-too-large)"),
    },
  }),
  scoped,
);
const discardRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: V2_IMPORT_PATHS.upload,
    tags,
    operationId: "v2Import.discard",
    summary: "Delete the export that was sent",
    description:
      "What was imported stays, with its documents. Runs stay listed. The files are deleted in the background, " +
      "within minutes.",
    middleware,
    responses: { 204: { description: "Deleted, or there was none" }, 409: busy },
  }),
  scoped,
);
const queued = "It runs in the background, for a minute or two: read it with v2Import.getRun until it ended.";
const notReady = problemResponse(
  "Parts are missing (upload-incomplete), a run is under way (import-running), or, for an import, pay is " +
    "undecided (pay-from-needed) or the trial run failed or was of another export (conflict)",
);
const trialRoute = classifyRoute(
  createRoute({
    method: "post",
    path: V2_IMPORT_PATHS.trials,
    tags,
    operationId: "v2Import.try",
    summary: "Try the import and save nothing",
    description: `The whole import, undone at the end, with a report of what it would do. ${queued} ${IDEMPOTENT}`,
    middleware,
    request: { body: body(Options) },
    responses: {
      202: json(Run, "The trial run"),
      404: problemResponse("No export was sent"),
      409: notReady,
      ...keyResponses,
    },
  }),
  scoped,
);
const confirmRoute = classifyRoute(
  createRoute({
    method: "post",
    path: V2_IMPORT_PATHS.confirm,
    tags,
    operationId: "v2Import.import",
    summary: "Import what a trial run showed",
    description:
      "The same export with the same options. All of it is imported or none is; no one is notified. It cannot be " +
      `undone, only replaced by another import while nothing was added since. Audited. ${queued} ${IDEMPOTENT}`,
    middleware,
    request: { params: runParams },
    responses: {
      202: json(Run, "The import"),
      404: problemResponse("No such trial run, or its export was deleted"),
      409: notReady,
      ...keyResponses,
    },
  }),
  scoped,
);
const runRoute = classifyRoute(
  createRoute({
    method: "get",
    path: V2_IMPORT_PATHS.run,
    tags,
    operationId: "v2Import.getRun",
    summary: "A trial run or import, and how it ended",
    middleware,
    request: { params: runParams },
    responses: { 200: json(Run, "The run"), 404: problemResponse("No such run") },
  }),
  scoped,
);
const reportRoute = classifyRoute(
  createRoute({
    method: "get",
    path: V2_IMPORT_PATHS.report,
    tags,
    operationId: "v2Import.getReport",
    summary: "Everything a trial run or import has to say",
    description:
      "As text and as data. An import's is kept; a trial run's is deleted 30 days after it ended, with the run.",
    middleware,
    request: { params: runParams },
    responses: {
      200: json(Report, "The report"),
      404: problemResponse("No such run, or it has not succeeded"),
    },
  }),
  scoped,
);

// The part's bytes, for the OpenAPI document only: declared on the route, the
// framework would read them as text.
export const V2_PART_BODY = {
  required: true,
  content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
} as const;

// A person or a program that holds the scope, never a truck's tablet.
const caller = (c: Context<PrincipalEnv>): SignedIn => {
  const p = anyCaller(c);
  if (p.kind === "device") throw forbidden("A device credential cannot import a company's records");
  return p;
};
const askerOf = (p: SignedIn): Asker => {
  const { actorClientId } = apiActor(p);
  return { principalId: p.principalId, clientId: actorClientId };
};

type Listed = Awaited<ReturnType<typeof listRuns>>[number];
const presentRun = ({ run: r, name, username }: Listed): z.infer<typeof Run> => ({
  id: r.id,
  kind: r.kind,
  status: r.status,
  options: r.options as RunOptions,
  trialId: r.trialId,
  createdAt: r.createdAt.toISOString(),
  startedAt: r.startedAt?.toISOString() ?? null,
  finishedAt: r.finishedAt?.toISOString() ?? null,
  by: { id: r.createdBy, name: name ?? username },
  failure: r.failure,
  summary: r.summary as RunSummary | null,
});

export function mountV2ImportRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps, store: BlobStore) {
  const { db } = deps;
  const state = async (): Promise<z.infer<typeof State>> => ({
    imported: await hasImport(db),
    maxPartBytes: PART_MAX,
    upload: await uploadState(db),
    runs: (await listRuns(db)).map(presentRun),
  });
  const write = <T>(c: Context<PrincipalEnv>, work: (tx: Tx, p: SignedIn) => Promise<T>): Promise<T> => {
    const authority = authorityFor(deps, c, caller(c), SCOPE.companyImport);
    return db.transaction(async (tx) => work(tx, await authority.current(tx)), authority.config);
  };
  // The daily prune looks too, should this be missed.
  const swept = async () => {
    await queueSweep(db).catch(() => {});
    deps.jobs?.wake();
  };
  const queue = async (c: Context<PrincipalEnv>, work: (tx: Tx, by: Asker) => Promise<{ id: string }>) => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, SCOPE.companyImport);
    const { body } = await replayOrRun(
      db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      c.req.path,
      async (tx, current) => {
        const { id } = await work(tx, askerOf(current));
        const [run] = await listRuns(tx, id);
        return { status: 202, body: presentRun(run as Listed) };
      },
      authority.config,
      authority.current,
    );
    deps.jobs?.wake();
    return body as z.infer<typeof Run>;
  };

  app.openapi(stateRoute, async (c) => {
    caller(c);
    return c.json(await state(), 200);
  });
  app.openapi(uploadRoute, async (c) => {
    const { format: _f, version: _v, ...manifest } = c.req.valid("json");
    await write(c, (tx, p) => startUpload(tx, p.principalId, manifest as UploadManifest));
    await swept();
    return c.json(await state(), 200);
  });
  app.openapi(partRoute, async (c) => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, SCOPE.companyImport);
    const { sha256 } = c.req.valid("param");
    await receivePart(db, store, sha256, new Uint8Array(await c.req.arrayBuffer()), authority.current);
    return c.body(null, 204);
  });
  app.openapi(discardRoute, async (c) => {
    await write(c, dropUpload);
    await swept();
    return c.body(null, 204);
  });
  app.openapi(trialRoute, async (c) => {
    const options = c.req.valid("json");
    return c.json(await queue(c, (tx, by) => startTrial(tx, by, options)), 202);
  });
  app.openapi(confirmRoute, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(await queue(c, (tx, by) => startImport(tx, by, id)), 202);
  });
  app.openapi(runRoute, async (c) => {
    caller(c);
    const [run] = await listRuns(db, c.req.valid("param").id);
    if (!run) throw notFound("No such run");
    return c.json(presentRun(run), 200);
  });
  app.openapi(reportRoute, async (c) => {
    caller(c);
    const report: RunReport | null = await reportOf(db, c.req.valid("param").id);
    if (!report) throw notFound("No such run, or it has not succeeded");
    return c.json(report, 200, { "cache-control": "no-store" });
  });
}
