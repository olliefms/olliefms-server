import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { BONUS_EXCUSES } from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { authorityFor, caller, IDEMPOTENT, idField, idOf, keyResponses } from "../fleet/http.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { pgErrorOf, problemResponse, UNIQUE_VIOLATION } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page, pageSchema } from "../http/pagination.js";
import { insufficientScope, notFound, Problem } from "../http/problems.js";
import { awardViewOf, namedAwardViewOf, programViewOf } from "../policy/bonuses.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadDriverPay } from "../policy/settlements.js";
import { tenantPaySchedule } from "../settlements/compute.js";
import { statementsOfAdjustments } from "../settlements/store.js";
import {
  decide,
  keep,
  listAwards,
  type NamedAward,
  readReferral,
  setExcuse,
  setReferral,
  undo,
} from "./awards.js";
import { type CrewMember, crewOf, today } from "./facts.js";
import {
  createProgram,
  deleteProgram,
  findProgram,
  listPrograms,
  type Program,
  refuse,
  updateProgram,
} from "./programs.js";
import { awardsIn, type Due, review, workOutBonuses } from "./results.js";
import {
  type BonusRules,
  employedOn,
  faultsOf,
  meant,
  payPeriodAt,
  periodAt,
  plusDays,
  rulesOn,
  type Span,
} from "./rules.js";
import {
  AwardOut,
  DecideBody,
  DriverBonuses,
  day,
  KeepBody,
  PreviewBody,
  PreviewOut,
  ProgramCreate,
  ProgramOut,
  ProgramPatchBody,
  ReasonBody,
  ResultsOut,
  ReviewOut,
} from "./schemas.js";

// Driver bonuses over HTTP (docs/design/bonuses.md): the programs, what waits
// for the office, its decisions, and a driver's own progress.

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const ok = <T extends z.ZodTypeAny>(description: string, schema: T) => ({
  description,
  content: json(schema),
});
const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const body = <T extends z.ZodTypeAny>(schema: T) => ({ body: { content: json(schema), required: true } });
const missing = (what: string) =>
  problemResponse(`No such ${what}, or not one the caller may see (not-found)`);
const invalid = { 400: problemResponse("An invalid field (validation)") };
const Id = z.object({ id: z.string() });

type Method = "get" | "post" | "put" | "patch" | "delete";
// What every route here has in common.
const base = (method: Method, operationId: string, scopes: [Scope, ...Scope[]]) => ({
  tags: ["settlements"],
  middleware: [requireScope(...scopes)],
  method,
  operationId,
});
const READ = SCOPE.driverSettlementsRead;
const WRITE = SCOPE.driverSettlementsWrite;

const listRoute = classifyRoute(
  createRoute({
    ...base("get", "bonusPrograms.list", [READ]),
    path: "/v1/bonus-programs",
    summary: "List the bonus programs",
    responses: { 200: ok("Every program, by name", z.object({ items: z.array(ProgramOut) })) },
  }),
  scoped(READ),
);
const addRoute = classifyRoute(
  createRoute({
    ...base("post", "bonusPrograms.create", [SCOPE.payWrite]),
    path: "/v1/bonus-programs",
    summary: "Set up a bonus program",
    description: IDEMPOTENT,
    request: body(ProgramCreate),
    responses: {
      201: ok("The program", ProgramOut),
      ...invalid,
      ...keyResponses,
      409: problemResponse("bonus-program-name (another has this name), or idempotency-in-progress"),
    },
  }),
  scoped(SCOPE.payWrite),
);
const getRoute = classifyRoute(
  createRoute({
    ...base("get", "bonusPrograms.get", [READ]),
    path: "/v1/bonus-programs/{id}",
    summary: "Read a bonus program",
    request: { params: Id },
    responses: { 200: ok("The program", ProgramOut), 404: missing("program") },
  }),
  scoped(READ),
);
const patchRoute = classifyRoute(
  createRoute({
    ...base("patch", "bonusPrograms.update", [SCOPE.payWrite]),
    path: "/v1/bonus-programs/{id}",
    summary: "Change a bonus program",
    description:
      "New rules count from the next period (paid by the event: from tomorrow), so what drivers work towards now " +
      `stays as they were told. A program that has begun ends with a period, today or later. ${IDEMPOTENT}`,
    request: { params: Id, ...body(ProgramPatchBody) },
    responses: {
      200: ok("The program", ProgramOut),
      ...invalid,
      ...keyResponses,
      404: missing("program"),
      409: problemResponse("bonus-program-state, bonus-program-name, or idempotency-in-progress"),
    },
  }),
  scoped(SCOPE.payWrite),
);
const deleteRoute = classifyRoute(
  createRoute({
    ...base("delete", "bonusPrograms.delete", [SCOPE.payWrite]),
    path: "/v1/bonus-programs/{id}",
    summary: "Delete a bonus program set up by mistake",
    description: `Only while none of its bonuses were decided; otherwise give it a last day. ${IDEMPOTENT}`,
    request: { params: Id },
    responses: {
      204: { description: "Deleted" },
      ...keyResponses,
      404: missing("program"),
      409: problemResponse("bonus-program-state, or idempotency-in-progress"),
    },
  }),
  scoped(SCOPE.payWrite),
);
const previewRoute = classifyRoute(
  createRoute({
    ...base("post", "bonusPrograms.preview", [SCOPE.payWrite]),
    path: "/v1/bonus-programs/preview",
    summary: "Try rules on past months",
    description:
      "Who would have earned what, and what it would have cost, had these rules counted then. Saves nothing. Needs " +
      "driver-settlements:read as well.",
    request: body(PreviewBody),
    responses: { 200: ok("Period by period, those who earn nothing included", PreviewOut), ...invalid },
  }),
  scoped(SCOPE.payWrite),
);
const resultsRoute = classifyRoute(
  createRoute({
    ...base("get", "bonusPrograms.results", [READ]),
    path: "/v1/bonus-programs/{id}/results",
    summary: "Read how drivers stand in a bonus program",
    request: {
      params: Id,
      query: z.object({
        on: day.optional().openapi({
          description:
            "Any day of the period; left out: today. For a program paid by the event, any day of the year to list",
        }),
      }),
    },
    responses: {
      200: ok("Every driver it is for, by name", ResultsOut),
      ...invalid,
      404: missing("program"),
    },
  }),
  scoped(READ),
);
const reviewRoute = classifyRoute(
  createRoute({
    ...base("get", "bonusAwards.review", [READ]),
    path: "/v1/bonus-awards/review",
    summary: "List the bonuses that wait for the office",
    description:
      "Bonuses of periods that are over and events that happened, not decided yet, and those a record changed under " +
      "since. Drivers who earned nothing are not on it. Left to itself it looks back 3 months, 2 quarters, a year, " +
      "or 100 days for events.",
    request: {
      query: z.object({
        programId: idField.optional(),
        from: day.optional().openapi({ description: "Look back to this day instead, at most 800 days" }),
      }),
    },
    responses: { 200: ok("The latest first", ReviewOut), ...invalid },
  }),
  scoped(READ),
);
const decideRoute = classifyRoute(
  createRoute({
    ...base("post", "bonusAwards.decide", [WRITE]),
    path: "/v1/bonus-awards",
    summary: "Approve or decline bonuses",
    description:
      "All of them or none. Each is worked out again first, and refused when it no longer comes to what was seen. An " +
      `approved bonus becomes a pay adjustment dated the period's last day, for the driver's next statement. ${IDEMPOTENT}`,
    request: body(DecideBody),
    responses: {
      200: ok("The decisions", z.object({ items: z.array(AwardOut) })),
      ...invalid,
      ...keyResponses,
      409: problemResponse(
        "bonus-changed (changed: which items, and what they come to now), bonus-decided, or idempotency-in-progress",
      ),
    },
  }),
  scoped(WRITE),
);
const awardsRoute = classifyRoute(
  createRoute({
    ...base("get", "bonusAwards.list", [READ]),
    path: "/v1/bonus-awards",
    summary: "List the decisions about bonuses",
    request: {
      query: listParamsSchema.extend({ programId: idField.optional(), driverId: idField.optional() }),
    },
    responses: {
      200: ok("Newest first, those taken back included", pageSchema(AwardOut)),
      400: problemResponse("A bad query (validation) or cursor (invalid-cursor)"),
    },
  }),
  scoped(READ),
);
const awardRoute = classifyRoute(
  createRoute({
    ...base("get", "bonusAwards.get", [READ]),
    path: "/v1/bonus-awards/{id}",
    summary: "Read a decision about a bonus",
    request: { params: Id },
    responses: { 200: ok("The decision", AwardOut), 404: missing("decision") },
  }),
  scoped(READ),
);
const undoRoute = classifyRoute(
  createRoute({
    ...base("post", "bonusAwards.undo", [WRITE]),
    path: "/v1/bonus-awards/{id}/undo",
    summary: "Take a decision about a bonus back",
    description:
      "Voids the pay adjustment it made; the bonus is then to be decided again. Not once an approved statement pays " +
      `it (409 settled). ${IDEMPOTENT}`,
    request: { params: Id, ...body(ReasonBody) },
    responses: {
      200: ok("The decision", AwardOut),
      ...invalid,
      ...keyResponses,
      404: missing("decision"),
      409: problemResponse("bonus-undone, settled, or idempotency-in-progress"),
    },
  }),
  scoped(WRITE),
);
const keepRoute = classifyRoute(
  createRoute({
    ...base("post", "bonusAwards.keep", [WRITE]),
    path: "/v1/bonus-awards/{id}/keep",
    summary: "Keep a decision although a record changed",
    description: `Takes it off the review list; what is paid stays. ${IDEMPOTENT}`,
    request: { params: Id, ...body(KeepBody) },
    responses: {
      200: ok("The decision", AwardOut),
      ...invalid,
      ...keyResponses,
      404: missing("decision"),
      409: problemResponse("bonus-changed, bonus-undone, or idempotency-in-progress"),
    },
  }),
  scoped(WRITE),
);
const mineRoute = classifyRoute(
  createRoute({
    ...base("get", "drivers.bonuses", [READ, SCOPE.driverSettlementsReadSelf]),
    path: "/v1/drivers/{id}/bonuses",
    summary: "Read a driver's bonuses",
    description:
      "How they stand in each program now, with what counted against them; what the office has still to decide; and " +
      "what it decided. With driver-settlements:read:self, the caller's own.",
    request: { params: Id },
    responses: { 200: ok("The driver's bonuses", DriverBonuses), 404: missing(DRIVER_KIND) },
  }),
  scoped(READ, SCOPE.driverSettlementsReadSelf),
);

const EXCUSE = "/v1/trips/{id}/stops/{stopId}/bonus-excuses/{what}" as const;
const ExcuseParams = z.object({ id: z.string(), stopId: z.string(), what: z.enum(BONUS_EXCUSES) });
const Excuse = z
  .object({
    tripStopId: z.string(),
    what: z.enum(BONUS_EXCUSES),
    reason: z.string(),
    excusedBy: z.string(),
    excusedAt: z.string().datetime(),
  })
  .openapi("BonusExcuse");
const excuseRoute = classifyRoute(
  createRoute({
    ...base("put", "trips.excuseForBonus", [WRITE]),
    path: EXCUSE,
    summary: "Leave a late stop or late paperwork out of bonuses",
    description: `For what the crew could not help. Drivers read the reason. ${IDEMPOTENT}`,
    request: { params: ExcuseParams, ...body(ReasonBody) },
    responses: {
      200: ok("The excuse", Excuse),
      ...invalid,
      ...keyResponses,
      404: missing("stop"),
      409: problemResponse("idempotency-in-progress"),
    },
  }),
  scoped(WRITE),
);
const unexcuseRoute = classifyRoute(
  createRoute({
    ...base("delete", "trips.countForBonus", [WRITE]),
    path: EXCUSE,
    summary: "Count an excused stop again",
    description: IDEMPOTENT,
    request: { params: ExcuseParams },
    responses: {
      204: { description: "It counts" },
      ...keyResponses,
      400: problemResponse("An unknown kind of excuse (validation)"),
      404: missing("stop"),
      409: problemResponse("idempotency-in-progress"),
    },
  }),
  scoped(WRITE),
);

const Referral = z
  .object({ referredBy: z.object({ id: z.string(), name: z.string() }).nullable() })
  .openapi("DriverReferral");
const referralRoute = classifyRoute(
  createRoute({
    ...base("get", "drivers.referral.get", [SCOPE.driversRead]),
    path: "/v1/drivers/{id}/referral",
    summary: "Read who referred a driver",
    request: { params: Id },
    responses: { 200: ok("Who referred them", Referral), 404: missing(DRIVER_KIND) },
  }),
  scoped(SCOPE.driversRead),
);
const putReferralRoute = classifyRoute(
  createRoute({
    ...base("put", "drivers.referral.put", [SCOPE.driversWrite]),
    path: "/v1/drivers/{id}/referral",
    summary: "Set who referred a driver",
    description: `A referral bonus pays the driver named here. ${IDEMPOTENT}`,
    request: { params: Id, ...body(z.object({ referredBy: idField.nullable() }).strict()) },
    responses: {
      200: ok("Who referred them", Referral),
      ...invalid,
      ...keyResponses,
      404: missing(DRIVER_KIND),
      409: problemResponse("idempotency-in-progress"),
    },
  }),
  scoped(SCOPE.driversWrite),
);

const noSuch = (what: string) => notFound(`${what} not found`);
const sum = (n: number[]) => Math.round(n.reduce((a, b) => a + b, 0) * 100) / 100;
const named = (d: Omit<Due, "result" | "rules">) => ({
  programId: d.program.id,
  programName: d.program.name,
  driverId: d.driver.id,
  driverName: d.driver.name,
  key: d.key,
  from: d.from,
  to: d.to,
});
const DAYS_BACK = 800;
const DECIDED_SHOWN = 50;

export function mountBonusRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const write = async <T>(
    c: Context<PrincipalEnv>,
    scope: Scope,
    what: string,
    work: (tx: Tx, current: SignedIn) => Promise<T | undefined>,
    status = 200,
  ): Promise<T> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, scope);
    try {
      const out = await replayOrRun(
        deps.db,
        c.req.header("idempotency-key"),
        p,
        c.req.method,
        c.req.path,
        async (tx, current) => {
          const done = await work(tx, current);
          if (done === undefined) throw noSuch(what);
          return { status, body: done };
        },
        authority.config,
        authority.current,
      );
      return out.body as T;
    } catch (err) {
      const pg = pgErrorOf(err);
      if (pg.code === UNIQUE_VIOLATION && pg.constraint === "bonus_program_name")
        throw new Problem(409, "bonus-program-name", "Conflict", "Another bonus program has this name");
      throw err;
    }
  };
  const need = (given: string, what: string) => {
    const id = idOf(given);
    if (!id) throw noSuch(what);
    return id;
  };
  const dayNow = async (db: Pick<Tx, "select"> = deps.db) => today(await fleetZone(db));
  const show = async (db: Pick<Tx, "select">, rows: NamedAward[]) => {
    const on = await statementsOfAdjustments(
      db,
      rows.flatMap((r) => (r.adjustmentId ? [r.adjustmentId] : [])),
    );
    return rows.map((r) => namedAwardViewOf(r, (r.adjustmentId && on.get(r.adjustmentId)) || null));
  };
  const showOne = async (db: Pick<Tx, "select">, id: string) =>
    (await show(db, (await listAwards(db, { id, limit: 1 })).rows))[0];

  // ---- programs ----
  app.openapi(listRoute, async (c) => {
    const on = await dayNow();
    return c.json({ items: (await listPrograms(deps.db)).map((p) => programViewOf(p, on)) }, 200);
  });
  app.openapi(addRoute, async (c) => {
    const input = c.req.valid("json");
    const out = await write(
      c,
      SCOPE.payWrite,
      "Program",
      async (tx, p) => {
        const made = await createProgram(tx, p, {
          ...input,
          description: input.description ?? null,
          endsOn: input.endsOn ?? null,
          rules: input.rules as BonusRules,
        });
        return made && programViewOf(made, await dayNow(tx));
      },
      201,
    );
    return c.json(out, 201);
  });
  app.openapi(previewRoute, async (c) => {
    const p = caller(c);
    if (!covers(p.scopes, READ)) throw insufficientScope(READ, c.get("scopePrefix"));
    const { period, from, to, ...input } = c.req.valid("json");
    const rules = input.rules as BonusRules;
    const faults = faultsOf(period, rules);
    if (faults.length) throw refuse(faults);
    const span =
      period === "event" || period === "pay_period"
        ? { from, to }
        : { from: periodAt(period, from).from, to: periodAt(period, to).to };
    // As if it had always been there.
    const program = {
      id: "",
      period,
      startsOn: "1900-01-01",
      endsOn: null,
      versions: [{ effectiveFrom: "1900-01-01", rules }],
    };
    const due = await workOutBonuses(deps.db, [{ program, span }], await crewOf(deps.db), new Date());
    const periods = [...new Set(due.map((d) => (period === "event" ? `${from}:${to}` : `${d.from}:${d.to}`)))]
      .sort()
      .map((s) => s.split(":") as [string, string])
      .map(([first, last]) => {
        const items = due.filter((d) => period === "event" || (d.from === first && d.to === last));
        return {
          from: first,
          to: last,
          total: sum(items.map((d) => d.result.amount ?? 0)),
          items: items.map((d) => ({
            driverId: d.driver.id,
            driverName: d.driver.name,
            key: d.key,
            result: d.result,
          })),
        };
      });
    return c.json(
      {
        total: sum(periods.map((x) => x.total)),
        waiting: due.filter((d) => d.result.amount === null).length,
        periods,
      },
      200,
    );
  });
  // The pay period to show a program's results for: of the drivers it is for,
  // when they are all paid by one schedule, else the company's. Those paid by
  // another are shown with their own periods that touch it.
  const frameOf = async (p: Program, crew: CrewMember[], on: string): Promise<Span> => {
    const who = (rulesOn(p.versions, on) ?? p.versions[0])?.rules.who;
    const spans = crew
      .filter((d) => who && meant(who, d) && employedOn(d, on))
      .map((d) => payPeriodAt(d.schedule, on));
    const [one] = spans;
    return one && spans.every((s) => s.from === one.from && s.to === one.to)
      ? one
      : payPeriodAt(await tenantPaySchedule(deps.db), on);
  };
  const program = async (given: string): Promise<Program> => {
    const found = await findProgram(deps.db, need(given, "Program"));
    if (!found) throw noSuch("Program");
    return found;
  };
  app.openapi(getRoute, async (c) =>
    c.json(programViewOf(await program(c.req.valid("param").id), await dayNow()), 200),
  );
  app.openapi(patchRoute, async (c) => {
    const id = need(c.req.valid("param").id, "Program");
    const { rules, ...input } = c.req.valid("json");
    const out = await write(c, SCOPE.payWrite, "Program", async (tx, p) => {
      const row = await updateProgram(tx, p, id, { ...input, rules: rules as BonusRules | undefined });
      return row && programViewOf(row, await dayNow(tx));
    });
    return c.json(out, 200);
  });
  app.openapi(deleteRoute, async (c) => {
    const id = need(c.req.valid("param").id, "Program");
    await write(
      c,
      SCOPE.payWrite,
      "Program",
      async (tx, p) => ((await deleteProgram(tx, p, id)) ? null : undefined),
      204,
    );
    return c.body(null, 204);
  });
  app.openapi(resultsRoute, async (c) => {
    const p = await program(c.req.valid("param").id);
    const now = await dayNow();
    const on = c.req.valid("query").on ?? now;
    const crew = await crewOf(deps.db);
    const span =
      p.period === "pay_period"
        ? await frameOf(p, crew, on)
        : periodAt(p.period === "event" ? "year" : p.period, on);
    const awards = await awardsIn(deps.db, p.id, span);
    const decided = new Set(awards.map((a) => `${a.programId}:${a.driverId}:${a.key}`));
    const due = await workOutBonuses(deps.db, [{ program: p, span }], crew, new Date(), decided);
    return c.json(
      {
        ...span,
        over: span.to < now,
        items: due.map((d) => {
          const award = awards.find((a) => a.driverId === d.driver.id && a.key === d.key);
          return { ...named(d), result: d.result, award: award ? awardViewOf(award) : null };
        }),
      },
      200,
    );
  });

  // ---- decisions ----
  app.openapi(reviewRoute, async (c) => {
    const q = c.req.valid("query");
    if (q.from && q.from < plusDays(await dayNow(), -DAYS_BACK))
      throw refuse([{ path: "from", message: `at most ${DAYS_BACK} days back` }]);
    const items = await review(deps.db, new Date(), q);
    return c.json(
      {
        items: items.map((r) => ({
          ...named(r),
          status: r.status,
          result: r.result,
          award: r.award && awardViewOf(r.award),
        })),
        total: sum(items.map((r) => (r.status === "to_review" ? (r.result?.amount ?? 0) : 0))),
      },
      200,
    );
  });
  app.openapi(decideRoute, async (c) => {
    const { decision, items } = c.req.valid("json");
    const out = await write(c, WRITE, "Bonus", async (tx, p) => {
      const rows = await decide(tx, p, decision, items);
      const shown = [];
      for (const r of rows) shown.push(await showOne(tx, r.id));
      return { items: shown };
    });
    return c.json(out as { items: z.infer<typeof AwardOut>[] }, 200);
  });
  app.openapi(awardsRoute, async (c) => {
    const q = c.req.valid("query");
    const rows = await listAwards(deps.db, {
      ...q,
      after: q.cursor ? decodeIdCursor(q.cursor).id : undefined,
    });
    const { items, ...more } = page(rows, q.limit, (r) => ({ id: r.id }));
    return c.json({ items: await show(deps.db, items), ...more }, 200);
  });
  app.openapi(awardRoute, async (c) => {
    const found = await showOne(deps.db, need(c.req.valid("param").id, "Decision"));
    if (!found) throw noSuch("Decision");
    return c.json(found, 200);
  });
  app.openapi(undoRoute, async (c) => {
    const id = need(c.req.valid("param").id, "Decision");
    const { reason } = c.req.valid("json");
    const out = await write(c, WRITE, "Decision", async (tx, p) =>
      (await undo(tx, p, id, reason)) ? showOne(tx, id) : undefined,
    );
    return c.json(out, 200);
  });
  app.openapi(keepRoute, async (c) => {
    const id = need(c.req.valid("param").id, "Decision");
    const { seen } = c.req.valid("json");
    const out = await write(c, WRITE, "Decision", async (tx, p) =>
      (await keep(tx, p, id, seen)) ? showOne(tx, id) : undefined,
    );
    return c.json(out, 200);
  });

  // ---- a driver's own ----
  app.openapi(mineRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const who = id && canReadDriverPay(caller(c), id) ? (await crewOf(deps.db, [id]))[0] : undefined;
    if (!who) throw noSuch("Driver");
    const now = new Date();
    const on = await dayNow();
    const programs = await listPrograms(deps.db);
    const about = (p: Program) => ({
      id: p.id,
      name: p.name,
      category: p.category,
      description: p.description,
      period: p.period,
    });
    const current = await workOutBonuses(
      deps.db,
      programs.flatMap((p) => {
        if (p.startsOn > on) return [];
        if (p.period === "event")
          return [{ program: p, span: { from: plusDays(on, 1), to: plusDays(on, 366) } }];
        if (p.endsOn && p.endsOn < on) return [];
        return [
          { program: p, span: p.period === "pay_period" ? { from: on, to: on } : periodAt(p.period, on) },
        ];
      }),
      [who],
      now,
    );
    const open = (await review(deps.db, now, { driver: who })).filter(
      (r) => r.status !== "changed" && r.result,
    );
    const decided = (await listAwards(deps.db, { driverId: who.id, limit: 200 })).rows
      .filter((a) => a.undoneAt === null)
      .slice(0, DECIDED_SHOWN);
    return c.json(
      {
        current: current.map((d) => ({
          program: about(d.program),
          key: d.key,
          from: d.from,
          to: d.to,
          // Whom else it is for is the office's.
          rules: withoutNames(d.rules),
          result: d.result,
        })),
        waiting: open.map((r) => ({
          program: about(r.program),
          key: r.key,
          from: r.from,
          to: r.to,
          result: r.result as Due["result"],
        })),
        decided: await show(deps.db, decided),
      },
      200,
    );
  });

  // ---- excuses and referrals ----
  const stopOf = (c: Context<PrincipalEnv>) => ({
    tripId: need(c.req.param("id") as string, "Stop"),
    stopId: need(c.req.param("stopId") as string, "Stop"),
  });
  app.openapi(excuseRoute, async (c) => {
    const at = { ...stopOf(c), what: c.req.valid("param").what };
    const { reason } = c.req.valid("json");
    const out = await write(c, WRITE, "Stop", async (tx, p) => {
      const row = await setExcuse(tx, p, at, reason);
      return (
        row && {
          tripStopId: row.tripStopId,
          what: row.what,
          reason: row.reason,
          excusedBy: row.excusedBy,
          excusedAt: row.excusedAt.toISOString(),
        }
      );
    });
    return c.json(out as z.infer<typeof Excuse>, 200);
  });
  app.openapi(unexcuseRoute, async (c) => {
    const at = { ...stopOf(c), what: c.req.valid("param").what };
    await write(c, WRITE, "Stop", (tx, p) => setExcuse(tx, p, at, null), 204);
    return c.body(null, 204);
  });
  app.openapi(referralRoute, async (c) => {
    const found = await readReferral(deps.db, need(c.req.valid("param").id, "Driver"));
    if (!found) throw noSuch("Driver");
    return c.json(found, 200);
  });
  app.openapi(putReferralRoute, async (c) => {
    const id = need(c.req.valid("param").id, "Driver");
    const { referredBy } = c.req.valid("json");
    return c.json(
      await write(c, SCOPE.driversWrite, "Driver", (tx, p) => setReferral(tx, p, id, referredBy)),
      200,
    );
  });
}

const withoutNames = (r: BonusRules): BonusRules => ({
  ...r,
  who: { ...r.who, driverIds: null, fleetIds: null, payPlanIds: null },
});
