import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { getTenantSetting, setTenantSetting } from "../db/schema/index.js";
import { registerChangeView } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { registerEventVisibility } from "../events/policy.js";
import { COMPANY_TIME_ZONE_SETTING, companyZone, lockFleet } from "../fleet/common.js";
import { authorityFor, caller, IDEMPOTENT, keyResponses } from "../fleet/http.js";
import { problemResponse, timeZone } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { classifyRoute } from "../policy/credentials.js";

// The company's own time zone: what its days are counted in wherever no
// terminal or facility says otherwise. Without one, the default terminal's.

const KIND = "company_time_zone";

const View = z
  .object({
    timeZone: z.string().nullable().openapi({ description: "The company's own; null: not set" }),
    effectiveTimeZone: z.string().openapi({ description: "What the company's days are counted in" }),
    source: z.enum(["company", "terminal", "default"]).openapi({
      description: "company: its own. terminal: the default terminal's. default: neither, so UTC.",
    }),
  })
  .openapi("CompanyTimeZone");
const Body = z
  .object({ timeZone: timeZone.nullable().openapi({ description: "An IANA name; null clears it" }) })
  .strict()
  .openapi("CompanyTimeZonePut");

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

async function view(db: Pick<Tx, "select">): Promise<z.infer<typeof View>> {
  const { zone, source } = await companyZone(db);
  return { timeZone: source === "company" ? zone : null, effectiveTimeZone: zone, source };
}

export async function setCompanyTimeZone(tx: Tx, actor: SignedIn, zone: string | null) {
  // Two at once would both record the same value as the one before.
  await lockFleet(tx);
  const before = await getTenantSetting<string>(tx, COMPANY_TIME_ZONE_SETTING);
  if (before === zone) return;
  await setTenantSetting(tx, COMPANY_TIME_ZONE_SETTING, zone);
  writeEvent(tx, {
    type: `${KIND}.updated`,
    entityKind: KIND,
    entityId: COMPANY_TIME_ZONE_SETTING,
    actor,
    payload: { changed: ["timeZone"], before: { timeZone: before }, after: { timeZone: zone } },
  });
}

registerEventVisibility(KIND, (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.terminalsRead));
registerChangeView<{ timeZone: string | null }>(KIND, {
  view: (row) => row,
  mask: () => new Set(["timeZone"]),
});

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/settings/time-zone",
    tags: ["settings"],
    operationId: "settings.timeZone.get",
    summary: "The company's time zone",
    middleware: [requireScope(SCOPE.terminalsRead)],
    responses: { 200: { description: "The time zone", content: json(View) } },
  }),
  { kind: "scoped", scopes: [SCOPE.terminalsRead] },
);

const putRoute = classifyRoute(
  createRoute({
    method: "put",
    path: "/v1/settings/time-zone",
    tags: ["settings"],
    operationId: "settings.timeZone.put",
    summary: "Set the company's time zone",
    description:
      "What the company's days are counted in: invoice and due dates, months and quarters, daily notices, and the " +
      "pay days of a driver with no terminal. A terminal's own zone still wins for whoever is based there. " +
      IDEMPOTENT,
    middleware: [requireScope(SCOPE.terminalsWrite)],
    request: { body: { content: json(Body), required: true } },
    responses: {
      200: { description: "The time zone", content: json(View) },
      400: problemResponse("Not a time zone (validation)"),
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  { kind: "scoped", scopes: [SCOPE.terminalsWrite] },
);

export function mountCompanyTimeZoneRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(getRoute, async (c) => {
    caller(c);
    return c.json(await view(deps.db), 200);
  });

  app.openapi(putRoute, async (c) => {
    const p = caller(c);
    const { timeZone: zone } = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.terminalsWrite);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PUT",
      "/v1/settings/time-zone",
      async (tx, current) => {
        await setCompanyTimeZone(tx, current, zone);
        return { status: 200, body: await view(tx) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as z.infer<typeof View>, 200);
  });
}
