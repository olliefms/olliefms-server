import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { problemResponse } from "../http/fields.js";
import { classifyRoute } from "../policy/credentials.js";
import { type AuditEntry, administrator, adminWriter } from "../tenancy/adminWrite.js";
import { FEATURE_NAMES } from "./catalog.js";
import { FeaturesIn } from "./fields.js";
import { describeFeatures, type FeaturesPatch, setFeatures, UNFINISHED } from "./store.js";

// The company's feature switches, for its administrators and the agents and
// service accounts that hold system:admin (docs/operations/feature-switches.md).

const FeatureSetting = z
  .object({
    name: z.string(),
    summary: z.string(),
    on: z.boolean(),
    offSince: z.string().datetime().nullable(),
    needs: z.array(z.string()).openapi({ description: "Features that must be on while this one is" }),
    neededBy: z.array(z.string()).openapi({ description: "Features that must be off while this one is" }),
    unfinished: z
      .array(
        z.object({
          what: z.string().openapi({ description: `One of ${UNFINISHED.join(", ")}` }),
          count: z.number().int(),
        }),
      )
      .openapi({
        description:
          "What is still to be done, or kept, in this feature: worth saying before switching it off, when " +
          "nobody is reminded of it any more. Empty: nothing of the kinds listed",
      }),
  })
  .openapi("FeatureSetting");
const FeatureSettings = z.object({ features: z.array(FeatureSetting) });

const auth = { kind: "scoped", scopes: [SCOPE.systemAdmin] } as const;
const answer = (description: string) => ({
  description,
  content: { "application/json": { schema: FeatureSettings } },
});

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/settings/features",
    tags: ["settings"],
    operationId: "settings.features.get",
    summary: "The features the company can switch off, and which are on",
    description: "What everyone else may know, which are on, is `features` in GET /v1/me.",
    middleware: [requireScope(SCOPE.systemAdmin)],
    responses: { 200: answer("Every feature") },
  }),
  auth,
);
const patchRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/settings/features",
    tags: ["settings"],
    operationId: "settings.features.update",
    summary: "Switch features off, or on again",
    description:
      "Changes the features named, all or none; repeating it changes nothing more. A feature that is off takes " +
      "no writes (403 feature-off) but those that take something back (x-taken-while-off), sends no reminders and puts nothing on the needs-attention list. Its " +
      "records are kept, can still be read and exported, and are all there when it is switched on again. " +
      "Counts at once. Audited.",
    middleware: [requireScope(SCOPE.systemAdmin)],
    request: { body: { content: { "application/json": { schema: FeaturesIn } }, required: true } },
    responses: {
      200: answer("Every feature, after the change"),
      400: problemResponse("An unknown feature, or a value that is not true or false (validation)"),
      409: problemResponse(
        "A feature would be on without one it needs: name both (feature-needed). Or factoring is to go off " +
          "while customers or open invoices still go to a factor (feature-in-use)",
      ),
    },
  }),
  auth,
);

const present = (rows: Awaited<ReturnType<typeof describeFeatures>>) => ({
  features: rows.map((r) => ({ ...r, offSince: r.offSince?.toISOString() ?? null })),
});

export function mountFeatureRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const adminWrite = adminWriter(deps);

  app.openapi(getRoute, async (c) => {
    administrator(c);
    return c.json(present(await describeFeatures(deps.db)), 200);
  });

  app.openapi(patchRoute, async (c) => {
    const patch = c.req.valid("json") as FeaturesPatch;
    const named = FEATURE_NAMES.filter((f) => patch[f] !== undefined);
    const features = Object.fromEntries(named.map((f) => [f, patch[f]]));
    const entries: AuditEntry[] = named.length
      ? [{ command: "tenant features set", draft: { target: named.join(" "), detail: { features } } }]
      : [];
    const rows = await adminWrite(c, SCOPE.systemAdmin, entries, async (tx) => {
      await setFeatures(tx, patch);
      return describeFeatures(tx);
    });
    return c.json(present(rows), 200);
  });
}
