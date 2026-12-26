import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { MINIMUM_PAY_BASES, MINIMUM_PAY_PER, MINIMUM_PAY_WHEN_MISSED } from "../db/schema/index.js";
import { authorityFor, caller, IDEMPOTENT, idOf, keyResponses } from "../fleet/http.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { problemResponse } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import "../policy/minimumPay.js";
import { type Level, MAX_DAYS_BACK, putTerms, readTerms, type TermsInput, type TermsView } from "./terms.js";

// Minimum pay over HTTP: what is guaranteed, by the company's terms or a
// driver's own.

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const places = (n: number, digits: number) =>
  Math.abs(Math.round(n * 10 ** digits) - n * 10 ** digits) < 1e-6;

const about = {
  basis:
    "pay: at least an amount of money. miles: at least so many miles, each missing one paid at a rate. none: no minimum, whatever the company has",
  amount: "With pay: US dollars",
  miles: "With miles: how many",
  ratePerMile:
    "With miles: what a missing mile pays. Null: the driver's (or their pay plan's) loadedRatePerMile",
  per: "What the amount or miles are for: a week of 7 days, whatever the pay period's length, or the whole pay period. Default week",
  daysPerWeek: "Days in a week the driver is to be available, which days missed are taken from. Default 5",
  whenMissed:
    "What days not available do: reduce lowers the minimum by their share; lose takes it away for that period. Default reduce",
  countsEmptyMiles: "Miles: deadhead miles count too. Default true",
  countsStopPay: "Pay: extra stop and detention pay count towards it, and aren't on top. Default true",
  countsOtherPay: "Pay: other_earning adjustments (layover, breakdown) count towards it. Default true",
  countsBonuses: "Pay: bonus adjustments count towards it. Default false: a bonus is always extra",
  creditsLaterTrips:
    "A trip driven in a period that was made up, and paid on a later statement, gives back what was made up for its days. Default true",
  startsOn: `The minimum counts on statements whose period begins on this day or later, YYYY-MM-DD, at most ${MAX_DAYS_BACK} days back. Left out: today, or as it was when a minimum already applied`,
};
const flag = (description: string) => z.boolean().optional().openapi({ description });

export const TermsPut = z
  .object({
    basis: z.enum(MINIMUM_PAY_BASES).openapi({ description: about.basis }),
    amount: z
      .number()
      .positive()
      .max(100_000)
      .refine((n) => places(n, 2), "at most two decimal places")
      .nullable()
      .optional()
      .openapi({ description: about.amount }),
    miles: z
      .number()
      .int()
      .positive()
      .max(50_000)
      .nullable()
      .optional()
      .openapi({ description: about.miles }),
    ratePerMile: z
      .number()
      .positive()
      .max(100)
      .refine((n) => places(n, 4), "at most four decimal places")
      .nullable()
      .optional()
      .openapi({ description: about.ratePerMile }),
    per: z.enum(MINIMUM_PAY_PER).optional().openapi({ description: about.per }),
    daysPerWeek: z.number().int().min(1).max(7).optional().openapi({ description: about.daysPerWeek }),
    whenMissed: z.enum(MINIMUM_PAY_WHEN_MISSED).optional().openapi({ description: about.whenMissed }),
    countsEmptyMiles: flag(about.countsEmptyMiles),
    countsStopPay: flag(about.countsStopPay),
    countsOtherPay: flag(about.countsOtherPay),
    countsBonuses: flag(about.countsBonuses),
    creditsLaterTrips: flag(about.creditsLaterTrips),
    startsOn: z.string().date().nullable().optional().openapi({ description: about.startsOn }),
  })
  .strict()
  .openapi("MinimumPayTermsPut");

const fields = {
  basis: z.enum(MINIMUM_PAY_BASES),
  amount: z.number().nullable(),
  miles: z.number().int().nullable(),
  ratePerMile: z.number().nullable(),
  per: z.enum(MINIMUM_PAY_PER),
  daysPerWeek: z.number().int(),
  whenMissed: z.enum(MINIMUM_PAY_WHEN_MISSED),
  countsEmptyMiles: z.boolean(),
  countsStopPay: z.boolean(),
  countsOtherPay: z.boolean(),
  countsBonuses: z.boolean(),
  creditsLaterTrips: z.boolean(),
  startsOn: z.string(),
};
export const MinimumPayEffective = z.object({ ...fields, from: z.enum(["own", "plan", "company"]) });
const Terms = z
  .object({
    own: z.object(fields).nullable().openapi({ description: "Set here; null: as the level above has it" }),
    effective: MinimumPayEffective.nullable().openapi({
      description:
        "What applies here, and the level it is from; null: nothing is set, or the driver settles through another",
    }),
  })
  .openapi("MinimumPayTerms");

const RULE =
  "A driver's own terms count whole in place of their pay plan's, and a plan's in place of the company's. The " +
  "company's and a plan's are for company drivers; " +
  "an owner-operator has a minimum only by terms of their own. A change applies to statements not yet approved. ";

const termsRoutes = <P extends string>(
  path: P,
  id: string,
  whose: string,
  notThere: string | null,
  // Whom the terms taken away covered, and what they have then.
  then: string,
) => {
  const params = notThere ? { params: z.object({ id: z.string() }) } : {};
  const gone = notThere
    ? { 404: problemResponse(`No such ${notThere}, or not one the caller may see (not-found)`) }
    : {};
  const base = { tags: ["settlements"], path };
  const ok = { description: "The terms", content: json(Terms) };
  return {
    get: classifyRoute(
      createRoute({
        ...base,
        middleware: [requireScope(SCOPE.payRead)],
        method: "get",
        operationId: `${id}.get`,
        summary: `Read ${whose} minimum pay terms`,
        request: params,
        responses: { 200: ok, ...gone },
      }),
      scoped(SCOPE.payRead),
    ),
    put: classifyRoute(
      createRoute({
        ...base,
        middleware: [requireScope(SCOPE.payWrite)],
        method: "put",
        operationId: `${id}.put`,
        summary: `Set ${whose} minimum pay terms`,
        description: `Replaces them whole. ${RULE}${IDEMPOTENT}`,
        request: { ...params, body: { content: json(TermsPut), required: true } },
        responses: {
          200: ok,
          400: problemResponse("An invalid field (validation)"),
          ...keyResponses,
          ...gone,
        },
      }),
      scoped(SCOPE.payWrite),
    ),
    delete: classifyRoute(
      createRoute({
        ...base,
        middleware: [requireScope(SCOPE.payWrite)],
        method: "delete",
        operationId: `${id}.delete`,
        summary: `Take ${whose} minimum pay terms away`,
        description: `${then} ${RULE}${IDEMPOTENT}`,
        request: params,
        responses: { 200: ok, ...keyResponses, ...gone },
      }),
      scoped(SCOPE.payWrite),
    ),
  };
};

const company = termsRoutes(
  "/v1/settings/minimum-pay",
  "settings.minimumPay",
  "the company's",
  null,
  "Only drivers with terms of their own, or on a pay plan with terms, then have a minimum.",
);
const ofPlan = termsRoutes(
  "/v1/pay-plans/{id}/minimum-pay",
  "payPlans.minimumPay",
  "a pay plan's own",
  "pay plan",
  "Its drivers then have the company's.",
);
const ofDriver = termsRoutes(
  "/v1/drivers/{id}/minimum-pay",
  "drivers.minimumPay",
  "a driver's own",
  DRIVER_KIND,
  "The driver then has their pay plan's, else the company's.",
);

const noSuch = (what: string) => notFound(`${what} not found`);

export function mountMinimumPayRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const read = async (l: Level, what: string) => {
    const terms = await readTerms(deps.db, l);
    if (!terms) throw noSuch(what);
    return terms;
  };
  const write = async (c: Context<PrincipalEnv>, l: Level, what: string, input: TermsInput | null) => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, SCOPE.payWrite);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      c.req.method,
      c.req.path,
      async (tx, current) => {
        const terms = await putTerms(tx, current, l, input);
        if (!terms) throw noSuch(what);
        return { status: 200, body: terms };
      },
      authority.config,
      authority.current,
    );
    return body as TermsView;
  };
  const crew = (c: Context<PrincipalEnv>): Level => {
    const id = idOf(c.req.param("id") as string);
    if (!id) throw noSuch("Driver");
    return { kind: "crew", id };
  };

  const plan = (c: Context<PrincipalEnv>): Level => {
    const id = idOf(c.req.param("id") as string);
    if (!id) throw noSuch("Pay plan");
    return { kind: "plan", id };
  };

  app.openapi(company.get, async (c) => c.json(await read({ kind: "company" }, "Terms"), 200));
  app.openapi(company.put, async (c) =>
    c.json(await write(c, { kind: "company" }, "Terms", c.req.valid("json")), 200),
  );
  app.openapi(company.delete, async (c) => c.json(await write(c, { kind: "company" }, "Terms", null), 200));
  app.openapi(ofPlan.get, async (c) => c.json(await read(plan(c), "Pay plan"), 200));
  app.openapi(ofPlan.put, async (c) => c.json(await write(c, plan(c), "Pay plan", c.req.valid("json")), 200));
  app.openapi(ofPlan.delete, async (c) => c.json(await write(c, plan(c), "Pay plan", null), 200));
  app.openapi(ofDriver.get, async (c) => c.json(await read(crew(c), "Driver"), 200));
  app.openapi(ofDriver.put, async (c) => c.json(await write(c, crew(c), "Driver", c.req.valid("json")), 200));
  app.openapi(ofDriver.delete, async (c) => c.json(await write(c, crew(c), "Driver", null), 200));
}
