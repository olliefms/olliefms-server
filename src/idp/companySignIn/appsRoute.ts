import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { classifyRoute, type PrincipalEnv, requireScope, SCOPE } from "../../core/auth/public.js";
import type { IdpDeps } from "../deps.js";
import { APP_NAME_MAX, APPS_MAX, appsOfSession } from "./apps.js";

const App = z
  .object({
    name: z.string().openapi({ description: `Plain text, up to ${APP_NAME_MAX} characters` }),
    url: z.string().openapi({ description: "An https address in its normal form, once in the list" }),
    icon: z.string().nullable().openapi({ description: "A data:image/png or data:image/webp address" }),
  })
  .openapi("CompanyApp");

const route = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/me/apps",
    tags: ["me"],
    operationId: "me.apps",
    summary: "Your apps at your company",
    description:
      "The list the company's own sign-in server sent when you signed in through it, for a menu of links. It " +
      "belongs to that sign-in: it never changes meanwhile, and is deleted when you sign out. A link lets " +
      "nobody in anywhere. Built-in sign-in only: with an external identity provider this route does not exist.",
    middleware: [requireScope(SCOPE.meRead)],
    responses: {
      200: {
        description: "Your apps",
        content: {
          "application/json": {
            schema: z
              .object({
                apps: z
                  .array(App)
                  .nullable()
                  .openapi({
                    description:
                      `Up to ${APPS_MAX}, in the server's order. Null: none was sent, as for a sign-in with a ` +
                      "password or passkey, or that sign-in has ended",
                  }),
              })
              .openapi("CompanyApps"),
          },
        },
      },
    },
  }),
  { kind: "scoped", scopes: [SCOPE.meRead] },
);

export function mountCompanyApps(app: OpenAPIHono<PrincipalEnv>, { db }: IdpDeps) {
  app.openapi(route, async (c) => {
    const p = c.get("principal");
    const apps =
      p.kind === "token" && p.sessionId
        ? await appsOfSession(db, { sessionId: p.sessionId, userId: p.subject })
        : null;
    return c.json({ apps }, 200, { "cache-control": "no-store" });
  });
}
