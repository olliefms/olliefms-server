import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { featuresOff } from "../features/store.js";
import { fleetToday } from "../fleet/common.js";
import { caller } from "../fleet/http.js";
import { problemResponse } from "../http/fields.js";
import { Problem } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { figuresFor } from "../policy/performance.js";
import {
  daysIn,
  performanceOf,
  plusDays,
  type Revenue,
  type Spending,
  sumRevenue,
  sumSpending,
  sumWork,
  type Work,
} from "./store.js";

// How the company and its fleet did over some days (docs/design/performance.md).

export const MAX_DAYS = 366;
const MAX_PIECES = 100;
const DEFAULT_DAYS = 28;

const count = (description: string) => z.number().int().openapi({ description });
const miles = (description: string) => z.number().openapi({ description });
const money = (description: string) => z.number().openapi({ description: `${description}, US dollars` });
const day = z.string().date();

const OnTimeBody = z
  .object({
    onTime: count("Arrived by the end of the appointment, to the minute"),
    of: count("Arrived at, with a booked time"),
  })
  .openapi("PerformanceOnTime");
const WorkBody = z
  .object({
    trips: count("Trips delivered, not cancelled"),
    tripsWithoutMiles: count(
      "Of those, the ones whose loaded or empty miles nobody entered and nothing calculated",
    ),
    loadedMiles: miles("Loaded miles of the trips delivered"),
    emptyMiles: miles("Their empty miles"),
    pickups: OnTimeBody,
    deliveries: OnTimeBody,
  })
  .openapi("PerformanceWork");
const RevenueBody = z
  .object({
    total: money(
      "Every revenue line of these loads, invoiced or not. Of a TONU not invoiced yet, only the fee",
    ),
    loads: count("Loads delivered, with administrative loads and trucks ordered and not used"),
    loadsWithoutRevenue: count("Of those, the ones with no revenue line yet, or a TONU with no fee"),
  })
  .openapi("PerformanceRevenue");
const SpendingBody = z
  .object({
    total: money("Approved expenses the company carries. Driver pay is not an expense"),
    byCategory: z.record(z.string(), z.number()),
  })
  .openapi("PerformanceSpending");

const figures = {
  work: WorkBody.optional().openapi({ description: "With trips:read and stops:read" }),
  revenue: RevenueBody.optional().openapi({ description: "With loads:read and rates:read" }),
  spending: SpendingBody.optional().openapi({
    description: "With expenses:read, unless the company has expenses switched off",
  }),
};
const Part = z.object({ from: day, to: day, ...figures }).openapi("PerformancePart");

const PerformanceBody = z
  .object({
    timeZone: z.string().openapi({ description: "The company's, whose days these are" }),
    current: Part,
    previous: Part.openapi({ description: "The same number of days just before" }),
    series: z.array(Part).openapi({
      description: "The days asked for in parts of `every` days, oldest first. Only the first can be shorter",
    }),
    trucks: z
      .array(WorkBody.extend({ id: z.string(), unitNumber: z.string() }))
      .optional()
      .openapi({
        description:
          "Every truck of the fleet, those that did nothing included, most miles first. With assets:read as well as " +
          "what work needs",
      }),
    customers: z
      .array(RevenueBody.extend({ id: z.string(), name: z.string() }))
      .optional()
      .openapi({ description: "The ten customers with the most revenue. With what revenue needs" }),
  })
  .openapi("Performance");

const Query = z.object({
  from: day.optional().openapi({
    description: `The first day, YYYY-MM-DD. Left out: ${DEFAULT_DAYS} days in all`,
  }),
  to: day.optional().openapi({
    description: `The last day. Left out: yesterday where the company is. At most ${MAX_DAYS} days in all`,
  }),
  every: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_DAYS)
    .default(7)
    .openapi({ description: `Days in each part of series, which has at most ${MAX_PIECES}` }),
});

const SCOPES = [SCOPE.tripsRead, SCOPE.loadsRead, SCOPE.expensesRead] as const;

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/performance",
    tags: ["performance"],
    operationId: "performance.get",
    summary: "How the company and its fleet did over some days",
    description:
      "Trips, miles, on-time stops, revenue and spending, beside the same number of days before, in parts for a " +
      "chart, by truck and for the biggest customers. Worked out at each call. A trip counts on the day it was " +
      "delivered, a stop on the day the truck arrived, a load's revenue on the day the load was delivered (an " +
      "administrative load's and a TONU's on its invoice's day, else the day it was entered or cancelled; so does an invoiced load with no delivery recorded), an " +
      "expense on the day it was incurred. Each group of figures is given only with the scopes it names.",
    middleware: [requireScope(...SCOPES)],
    request: { query: Query },
    responses: {
      200: { description: "The figures", content: { "application/json": { schema: PerformanceBody } } },
      400: problemResponse("Days that are out of order, too many or not over yet (validation)"),
      422: problemResponse("Too much to add up in time: ask for fewer days (list-too-slow)"),
      429: problemResponse("The company is reading many long lists at once (too-many-requests)"),
    },
  }),
  { kind: "scoped", scopes: SCOPES },
);

const bad = (detail: string) => new Problem(400, "validation", "Validation Failed", detail);
const dollars = (n: number) => n / 100;
const revenueBody = ({ cents, ...r }: Revenue) => ({ total: dollars(cents), ...r });
const spendingBody = (s: Spending) => ({
  total: dollars(s.cents),
  byCategory: Object.fromEntries(Object.entries(s.byCategory).map(([k, v]) => [k, dollars(v)])),
});

export function mountPerformanceRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const q = c.req.valid("query");
    const today = await fleetToday(deps.db, new Date());
    const to = q.to ?? (q.from && q.from >= today ? today : plusDays(today, -1));
    const from = q.from ?? plusDays(to, 1 - DEFAULT_DAYS);
    if (from > to) throw bad("from must not be after to");
    if (to > today) throw bad("to must not be after today");
    if (from < "2000-01-01") throw bad("from must not be before 2000");
    const length = daysIn(from, to);
    if (length > MAX_DAYS) throw bad(`Ask for at most ${MAX_DAYS} days`);
    if (Math.ceil(length / q.every) > MAX_PIECES)
      throw bad(`Ask for at most ${MAX_PIECES} parts: a larger every, or fewer days`);
    const wanted = figuresFor(p, await featuresOff(deps.db));
    // All of one moment. Limited as a list is (src/http/listLimits.ts).
    const found = await deps.db.transaction((tx) => performanceOf(tx, { from, to }, q.every, wanted), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
    const part = (days: { from: string; to: string }, first: number, last = first) => {
      const of = <T>(all: T[] | null) => all?.slice(first, last + 1);
      const work: Work[] | undefined = of(found.work);
      const revenue = of(found.revenue);
      const spending = of(found.spending);
      return {
        ...days,
        ...(work ? { work: sumWork(work) } : {}),
        ...(revenue ? { revenue: revenueBody(sumRevenue(revenue)) } : {}),
        ...(spending ? { spending: spendingBody(sumSpending(spending)) } : {}),
      };
    };
    return c.json(
      {
        timeZone: found.timeZone,
        current: part({ from, to }, 1, found.pieces.length),
        previous: part(found.previous, 0),
        series: found.pieces.map((days, i) => part(days, i + 1)),
        ...(found.trucks ? { trucks: found.trucks } : {}),
        ...(found.customers ? { customers: found.customers.map(revenueBodyOf) } : {}),
      },
      200,
    );
  });
}
const revenueBodyOf = ({ id, name, ...r }: { id: string; name: string } & Revenue) => ({
  id,
  name,
  ...revenueBody(r),
});
