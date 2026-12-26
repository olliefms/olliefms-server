import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import {
  AWAY_CORRECTIONS,
  AWAY_KINDS,
  PER_DIEM_FUNDINGS,
  PER_DIEM_METHODS,
  PER_DIEM_SHARES,
} from "../db/schema/index.js";
import { contentDisposition } from "../documents/routes.js";
import { authorityFor, caller, IDEMPOTENT, idField, idOf, keyResponses } from "../fleet/http.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { notFound } from "../http/problems.js";
import { planShownFor, planToChangeFor } from "../payPlans/store.js";
import { classifyRoute } from "../policy/credentials.js";
import { awayDayViewOf } from "../policy/perDiem.js";
import { canReadDriverPay } from "../policy/settlements.js";
import { countedIn } from "./counted.js";
import { renderDaysAwayPdf } from "./pdf.js";
import { correctDays, findCrew, listAwayDays } from "./store.js";
import { type Level, MAX_DAYS_BACK, putTerms, readTerms } from "./terms.js";

// Per diem over HTTP: what it pays, and the days drivers were away.

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const ok = <T extends z.ZodTypeAny>(description: string, schema: T) => ({
  description,
  content: json(schema),
});
const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const READ_DAYS = [SCOPE.driverSettlementsRead, SCOPE.driverSettlementsReadSelf] as const;
const Id = z.object({ id: z.string() });
const day = z.string().date();
const missing = (what: string) =>
  problemResponse(`No such ${what}, or not one the caller may see (not-found)`);

const places = (n: number, digits: number) =>
  Math.abs(Math.round(n * 10 ** digits) - n * 10 ** digits) < 1e-6;
const share = (which: string) =>
  z
    .union(
      PER_DIEM_SHARES.map((v) => z.literal(v)) as [
        z.ZodLiteral<0>,
        z.ZodLiteral<50>,
        ...z.ZodLiteral<75 | 100>[],
      ],
    )
    .nullable()
    .optional()
    .openapi({
      type: ["integer", "null"],
      enum: [...PER_DIEM_SHARES, null],
      description: `Percent of a day paid for the day a driver ${which}: 0, 50, 75 or 100. Paid per day only. Default 75`,
    });

const companyFields = {
  method: z.enum(PER_DIEM_METHODS).nullable().optional().openapi({
    description:
      "per_day: an amount for each day away. per_mile: an amount for each mile of trips with a night away",
  }),
  dailyAmount: z
    .number()
    .positive()
    .max(1000)
    .refine((n) => places(n, 2), "at most two decimal places")
    .nullable()
    .optional()
    .openapi({ description: "Paid per day: US dollars for a full day" }),
  amountPerMile: z
    .number()
    .positive()
    .max(10)
    .refine((n) => places(n, 4), "at most four decimal places")
    .nullable()
    .optional()
    .openapi({ description: "Paid per mile: US dollars, for loaded and deadhead miles" }),
  startsOn: day
    .nullable()
    .optional()
    .openapi({
      description: `The first day paid, YYYY-MM-DD, at most ${MAX_DAYS_BACK} days back. Left out when per diem is switched on: today`,
    }),
  homeMiles: z.number().int().min(1).max(200).nullable().optional().openapi({
    description: "Within this many miles of a home place is home. Default 25",
  }),
};
const shares = { leavingShare: share("leaves home"), returningShare: share("gets back home") };
const how = {
  funding: z
    .enum(PER_DIEM_FUNDINGS)
    .nullable()
    .optional()
    .openapi({
      description:
        "Where per diem comes from. on_top (the default): extra to the pay. lower_rate: trips dispatched from then " +
        "on pay wagePercent of their rates, whether or not they have a night away, and per diem goes beside it. " +
        "from_total: the pay for trips stays the same and part of it is paid as per diem, which the IRS can treat " +
        "as wages (Rev. Rul. 2012-25)",
    }),
  wagePercent: z
    .number()
    .min(1)
    .max(99.9999)
    .refine((n) => places(n, 4), "at most four decimal places")
    .nullable()
    .optional()
    .openapi({ description: "lower_rate: what trips pay, in percent of the regular rates", example: 80 }),
  driversChoose: z.boolean().nullable().optional().openapi({
    description: "true: only drivers who joined (joined in their own terms) are paid per diem",
  }),
  acceptTaxRisk: z.boolean().optional().openapi({
    description: "Must be true to change funding to from_total: the company takes the tax risk. Not kept",
  }),
};
const joined = z.boolean().nullable().optional().openapi({
  description:
    "The driver chose per diem, where the company lets drivers choose. From today unless startsOn says",
});
const homeFacilityId = idField.nullable().optional().openapi({
  description: "Where this driver lives or keeps the truck: home to them beside their terminal",
});

export const TermsPut = z
  .object({ ...companyFields, ...shares, ...how })
  .strict()
  .openapi("PerDiemTermsPut");
const DriverTermsPut = z
  .object({ ...companyFields, joined, homeFacilityId })
  .strict()
  .openapi("DriverPerDiemTermsPut");

// What applies, each field from the nearest level that sets it.
export const PerDiemEffective = z.object({
  method: z.enum(PER_DIEM_METHODS),
  dailyAmount: z.number().nullable(),
  amountPerMile: z.number().nullable(),
  leavingShare: z
    .number()
    .int()
    .openapi({ enum: [...PER_DIEM_SHARES] }),
  returningShare: z
    .number()
    .int()
    .openapi({ enum: [...PER_DIEM_SHARES] }),
  funding: z.enum(PER_DIEM_FUNDINGS),
  wagePercent: z.number().nullable(),
  driversChoose: z.boolean(),
  startsOn: z.string().nullable(),
  homeMiles: z.number().int(),
});

const Terms = z
  .object({
    own: z
      .object({
        method: z.enum(PER_DIEM_METHODS).nullable(),
        dailyAmount: z.number().nullable(),
        amountPerMile: z.number().nullable(),
        leavingShare: z
          .number()
          .int()
          .nullable()
          .openapi({ enum: [...PER_DIEM_SHARES, null] }),
        returningShare: z
          .number()
          .int()
          .nullable()
          .openapi({ enum: [...PER_DIEM_SHARES, null] }),
        funding: z.enum(PER_DIEM_FUNDINGS).nullable(),
        wagePercent: z.number().nullable(),
        driversChoose: z.boolean().nullable(),
        joined: z.boolean().nullable(),
        startsOn: z.string().nullable(),
        homeMiles: z.number().int().nullable(),
        homeFacilityId: z.string().nullable(),
      })
      .openapi({ description: "Set here; null: as the level above has it" }),
    effective: PerDiemEffective.openapi({
      description:
        "What applies here (method none for a driver who hasn't joined), each field from the nearest level that sets it",
    }),
  })
  .openapi("PerDiemTerms");

const AwayDay = z
  .object({
    day: z.string().openapi({ description: "In the driver's pay time zone" }),
    counts: z
      .enum(AWAY_KINDS)
      .nullable()
      .openapi({ description: "What it is paid as; null: not a day away" }),
    found: z.enum(AWAY_KINDS).nullable().openapi({ description: "What the server worked out" }),
    needsReview: z
      .boolean()
      .openapi({ description: "Not certain; a statement waits until it is confirmed or corrected" }),
    awayFrom: z.string().datetime(),
    awayTo: z.string().datetime(),
    place: z.string().nullable().openapi({ description: "The town near where the day ended" }),
    jurisdiction: z.string().nullable().openapi({ description: "Its state or province" }),
    tripId: z.string().nullable(),
    correction: z
      .object({
        counts: z.enum(AWAY_CORRECTIONS),
        reason: z.string(),
        by: z.string(),
        at: z.string().datetime(),
      })
      .nullable(),
    settlementId: z.string().nullable().openapi({ description: "The approved statement that counted it" }),
  })
  .openapi("AwayDay");
const AwayDays = z
  .object({
    items: z.array(AwayDay),
    counted: z.array(z.object({ from: z.string(), to: z.string() })).openapi({
      description:
        "The days asked for that were counted, oldest first: that another day has no item says nothing, for " +
        "nobody at the company was paid per diem then, or the driver had no home place to count from",
    }),
  })
  .openapi("AwayDays");

const MAX_RANGE = 366;
const span = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;
const Correct = z
  .object({
    from: day,
    to: day.openapi({ description: "The same day for one; at most 31 days in all" }),
    counts: z
      .enum([...AWAY_CORRECTIONS, "as_found"])
      .nullable()
      .openapi({
        description:
          "What the days were; none: not away. as_found: right as they were found; days already corrected stay as they are. null: takes a correction back",
      }),
    reason: singleLine(500)
      .optional()
      .openapi({ description: "Needed with leaving, full, returning and none" }),
  })
  .strict()
  .refine((v) => span(v.from, v.to) >= 0, { path: ["to"], message: "is before from" })
  .refine((v) => span(v.from, v.to) < 31, { path: ["to"], message: "at most 31 days" })
  .refine((v) => v.counts === null || v.counts === "as_found" || v.reason !== undefined, {
    path: ["reason"],
    message: "say why",
  })
  .openapi("AwayDaysCorrection");

const APPLIES =
  "Replaces them whole: a field left out is as the level above has it, but funding, wagePercent, driversChoose and " +
  "joined stay as they are; null clears one. A change applies to every day and trip not yet on an approved " +
  "statement, but a trip keeps the funding and wagePercent it was dispatched with. A driver no longer paid per diem " +
  "gets the full rates on trips not settled yet. ";
const termsRoutes = <P extends string, B extends z.ZodTypeAny>(
  path: P,
  id: string,
  whose: string,
  notThere: string | null,
  put: B,
) => {
  const params = notThere ? { params: Id } : {};
  const gone = notThere ? { 404: missing(notThere) } : {};
  return {
    get: classifyRoute(
      createRoute({
        tags: ["settlements"],
        middleware: [requireScope(SCOPE.payRead)],
        method: "get",
        path,
        operationId: `${id}.get`,
        summary: `Read ${whose} per diem terms`,
        request: params,
        responses: { 200: ok("The terms", Terms), ...gone },
      }),
      scoped(SCOPE.payRead),
    ),
    put: classifyRoute(
      createRoute({
        tags: ["settlements"],
        middleware: [requireScope(SCOPE.payWrite)],
        method: "put",
        path,
        operationId: `${id}.put`,
        summary: `Set ${whose} per diem terms`,
        description: APPLIES + IDEMPOTENT,
        request: { ...params, body: { content: json(put), required: true } },
        responses: {
          200: ok("The terms", Terms),
          400: problemResponse("An invalid field (validation)"),
          ...keyResponses,
          ...gone,
        },
      }),
      scoped(SCOPE.payWrite),
    ),
  };
};

const company = termsRoutes("/v1/settings/per-diem", "settings.perDiem", "the company's", null, TermsPut);
const atTerminal = termsRoutes(
  "/v1/terminals/{id}/per-diem",
  "terminals.perDiem",
  "a terminal's own",
  "terminal",
  TermsPut,
);
const ofPlan = termsRoutes(
  "/v1/pay-plans/{id}/per-diem",
  "payPlans.perDiem",
  "a pay plan's own",
  "pay plan",
  TermsPut,
);
const ofDriver = termsRoutes(
  "/v1/drivers/{id}/per-diem",
  "drivers.perDiem",
  "a driver's own",
  DRIVER_KIND,
  DriverTermsPut,
);

const listRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...READ_DAYS)],
    method: "get",
    path: "/v1/drivers/{id}/days-away",
    operationId: "drivers.daysAway.list",
    summary: "List a driver's days away from home",
    description:
      "Worked out hourly from where the driver's truck was and their trips, while anyone at the company is paid per " +
      "diem. Today is never among them. With driver-settlements:read:self, the caller's own.",
    request: {
      params: Id,
      query: z
        .object({ from: day, to: day.openapi({ description: `At most ${MAX_RANGE} days in all` }) })
        .refine((v) => span(v.from, v.to) >= 0 && span(v.from, v.to) < MAX_RANGE, {
          path: ["to"],
          message: `must be from \`from\` to ${MAX_RANGE - 1} days after it`,
        }),
    },
    responses: {
      200: ok("The days away, oldest first", AwayDays),
      400: problemResponse("A bad range (validation)"),
      404: missing(DRIVER_KIND),
    },
  }),
  scoped(...READ_DAYS),
);

const correctRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(SCOPE.driverSettlementsWrite)],
    method: "post",
    path: "/v1/drivers/{id}/days-away/corrections",
    operationId: "drivers.daysAway.correct",
    summary: "Confirm or correct a driver's days away",
    description: `Not days an approved statement paid (409 settled). A correction outlasts later counting. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(Correct), required: true } },
    responses: {
      200: ok("The days in the range", AwayDays),
      400: problemResponse("An invalid field (validation)"),
      ...keyResponses,
      404: missing(DRIVER_KIND),
      409: problemResponse("settled, or idempotency-in-progress"),
    },
  }),
  scoped(SCOPE.driverSettlementsWrite),
);

const pdfRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...READ_DAYS)],
    method: "get",
    path: "/v1/drivers/{id}/days-away/pdf",
    operationId: "drivers.daysAway.pdf",
    summary: "Download a driver's days away in a year as a PDF",
    description:
      "The days, where they rested, and which part of the year was counted. For an owner-operator's own taxes it has " +
      "the IRS daily rate too, but for days already paid tax-free; an employee can't deduct them. With " +
      "driver-settlements:read:self, the caller's own.",
    request: { params: Id, query: z.object({ year: z.coerce.number().int().min(2000).max(2100) }) },
    responses: {
      200: { description: "The PDF" },
      400: problemResponse("A bad year (validation)"),
      404: missing(DRIVER_KIND),
    },
  }),
  scoped(...READ_DAYS),
);

const noSuch = (what: string) => notFound(`${what} not found`);

export function mountPerDiemRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const write = async <T>(
    c: Context<PrincipalEnv>,
    scope: Scope,
    what: string,
    work: (tx: Tx, current: SignedIn) => Promise<T | undefined>,
  ): Promise<T> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, scope);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      c.req.method,
      c.req.path,
      async (tx, current) => {
        const out = await work(tx, current);
        if (out === undefined) throw noSuch(what);
        return { status: 200, body: out };
      },
      authority.config,
      authority.current,
    );
    return body as T;
  };
  const level = (kind: "terminal" | "plan" | "crew", given: string, what: string): Level => {
    const id = idOf(given);
    if (!id) throw noSuch(what);
    return { kind, id };
  };
  const read = async (l: Level, what: string) => {
    const terms = await readTerms(deps.db, l);
    if (!terms) throw noSuch(what);
    return terms;
  };

  app.openapi(company.get, async (c) => c.json(await read({ kind: "company" }, "Terms"), 200));
  app.openapi(company.put, async (c) => {
    const input = c.req.valid("json");
    return c.json(
      await write(c, SCOPE.payWrite, "Terms", (tx, p) => putTerms(tx, p, { kind: "company" }, input)),
      200,
    );
  });
  app.openapi(ofPlan.get, async (c) =>
    c.json(await read(level("plan", c.req.param("id") as string, "Pay plan"), "Pay plan"), 200),
  );
  app.openapi(ofPlan.put, async (c) => {
    const at = level("plan", c.req.param("id") as string, "Pay plan");
    const input = c.req.valid("json");
    return c.json(await write(c, SCOPE.payWrite, "Pay plan", (tx, p) => putTerms(tx, p, at, input)), 200);
  });
  // Once there are pay plans, the terms of the plan the terminal became.
  app.openapi(atTerminal.get, async (c) => {
    const at = level("terminal", c.req.param("id") as string, "Terminal");
    const planId = at.kind === "terminal" ? await planShownFor(deps.db, at.id) : null;
    return c.json(await read(planId ? { kind: "plan", id: planId } : at, "Terminal"), 200);
  });
  app.openapi(atTerminal.put, async (c) => {
    const at = level("terminal", c.req.param("id") as string, "Terminal");
    const input = c.req.valid("json");
    return c.json(
      await write(c, SCOPE.payWrite, "Terminal", async (tx, p) => {
        if (at.kind !== "terminal") return undefined;
        const planId = await planToChangeFor(tx, p, at.id);
        return putTerms(tx, p, planId ? { kind: "plan", id: planId } : at, input);
      }),
      200,
    );
  });
  app.openapi(ofDriver.get, async (c) =>
    c.json(await read(level("crew", c.req.param("id") as string, "Driver"), "Driver"), 200),
  );
  app.openapi(ofDriver.put, async (c) => {
    const at = level("crew", c.req.param("id") as string, "Driver");
    const input = c.req.valid("json");
    return c.json(await write(c, SCOPE.payWrite, "Driver", (tx, p) => putTerms(tx, p, at, input)), 200);
  });

  const mine = async (c: Context<PrincipalEnv>, given: string) => {
    const id = idOf(given);
    const who = id && canReadDriverPay(caller(c), id) ? await findCrew(deps.db, id) : undefined;
    if (!who) throw noSuch("Driver");
    return who;
  };
  app.openapi(listRoute, async (c) => {
    const who = await mine(c, c.req.valid("param").id);
    const { from, to } = c.req.valid("query");
    const items = (await listAwayDays(deps.db, who.id, from, to)).map(awayDayViewOf);
    return c.json({ items, counted: await countedIn(deps.db, who.id, { from, to }) }, 200);
  });
  app.openapi(correctRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const out = await write(c, SCOPE.driverSettlementsWrite, "Driver", async (tx, p) => {
      const rows = id ? await correctDays(tx, p, id, input) : undefined;
      return rows && { items: rows.map(awayDayViewOf), counted: await countedIn(tx, id as string, input) };
    });
    return c.json(out, 200);
  });
  app.openapi(pdfRoute, async (c) => {
    const who = await mine(c, c.req.valid("param").id);
    const { year } = c.req.valid("query");
    const whole = { from: `${year}-01-01`, to: `${year}-12-31` };
    const pdf = await renderDaysAwayPdf(deps.db, who, year, {
      rows: await listAwayDays(deps.db, who.id, whole.from, whole.to),
      counted: await countedIn(deps.db, who.id, whole),
    });
    return c.body(pdf as Uint8Array<ArrayBuffer>, 200, {
      "content-type": "application/pdf",
      "content-length": String(pdf.byteLength),
      "content-disposition": contentDisposition(`Days-away-${year}-${who.name}.pdf`),
      "cache-control": "private, no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
  });
}
