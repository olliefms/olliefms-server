import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { problemResponse } from "../http/fields.js";
import { Problem } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { usageBetween } from "./store.js";

// What each company uses of what costs the operator money (docs/design/usage.md).

const MAX_DAYS = 400;
const Days = z
  .object({
    from: z.string().date().openapi({ description: "The first day (UTC)" }),
    to: z
      .string()
      .date()
      .openapi({ description: `The last day (UTC), in it: at most ${MAX_DAYS} days in all` }),
  })
  .strict();

const count = (description: string) => z.number().int().openapi({ description });
const stored = (description: string) => z.number().int().nullable().openapi({ description });

const counts = {
  requests: count("Requests to this server"),
  serverMs: count("Milliseconds until the answers to them began, waiting included"),
  sentBytes: count("Bytes handed to the connection in answer to them"),
  mapRequests: count("Requests to the routing service"),
  addressLookups: count("Requests to the geocoding services"),
  emails: count("Emails sent through the server's own mail server, not the tenant's"),
};

const Usage = z
  .object({
    from: z.string().date(),
    to: z.string().date(),
    countedFrom: z
      .string()
      .date()
      .nullable()
      .openapi({ description: "The first day anything was counted, whatever `from` is; null: nothing yet" }),
    measuredOn: z.string().date().nullable().openapi({
      description: "When files and the database were last measured by the last day; null: not by then",
    }),
    databaseBytes: stored(
      "The whole database on measuredOn, with the server's own part, which no tenant's databaseBytes has",
    ),
    routingAllowance: z
      .object({
        limit: z.number().int(),
        remaining: z.number().int(),
        resetsAt: z.string().datetime(),
        at: z.string().datetime().openapi({ description: "When the service said so" }),
      })
      .nullable()
      .openapi({
        description:
          "What the hosted routing service (openrouteservice) last said is left of its allowance, whoever used it. " +
          "null: it has said nothing since the allowance last began anew, or is not used",
      }),
    mapRequestDays: z.array(z.object({ day: z.string().date(), requests: z.number().int() })).openapi({
      description: "Requests to the routing service, all tenants together, on days there were any",
    }),
    deletedTenants: z.object(counts).openapi({
      description: "What tenants used that are deleted since, demos that ended among them, added up",
    }),
    tenants: z
      .array(
        z.object({
          slug: z.string(),
          demo: z.boolean(),
          ...counts,
          fileBytes: stored("Its files, when last measured by the last day; null: not measured by then"),
          databaseBytes: stored("Its part of the database with indexes, measured with fileBytes"),
        }),
      )
      .openapi({ description: "Every tenant that wasn't deleted, by slug" }),
  })
  .openapi("InstanceUsage");

const usageRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/instance/usage",
    tags: ["instance"],
    operationId: "instance.usage.get",
    summary: "What each tenant uses of what costs money",
    description:
      "For the server's operator, at the default tenant's address only. Sums over days, kept for 400 days. Counted for seeing " +
      "who is expensive to serve, not for charging: up to a minute behind, and a server that is killed loses that minute.",
    middleware: [requireScope(SCOPE.instanceRead)],
    request: { query: Days },
    responses: {
      200: { description: "The use", content: { "application/json": { schema: Usage } } },
      400: problemResponse("A bad period (validation)"),
    },
  }),
  { kind: "scoped", scopes: [SCOPE.instanceRead] },
);

export function mountUsageRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(usageRoute, async (c) => {
    const { from, to } = c.req.valid("query");
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
    if (!(days >= 1 && days <= MAX_DAYS) || from < "2000" || to > "2100")
      throw new Problem(
        400,
        "validation",
        "Validation Failed",
        `to: must be from's day or later, ${MAX_DAYS} days in all at most`,
      );
    return c.json(await usageBetween(deps.db, from, to), 200);
  });
}
