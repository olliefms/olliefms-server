import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AuditDraft } from "../cli/audit.js";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { problemResponse } from "../http/fields.js";
import { Problem } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { administrator, adminWriter } from "../tenancy/adminWrite.js";
import { forgetChrome, getChrome, switchChrome } from "./store.js";

// The company's switch for its chrome module (docs/operations/chrome-modules.md).
// Which module it is, being code, is the operator's to say (`olliefms tenant chrome set`).

const ChromeSetting = z
  .object({
    chrome: z
      .object({
        path: z.string().openapi({ description: "Its description, on the office app's own host" }),
        on: z.boolean(),
      })
      .nullable()
      .openapi({ description: "null: whoever runs the server has set up none for this company" }),
  })
  .openapi("ChromeSetting");

const auth = { kind: "scoped", scopes: [SCOPE.systemAdmin] } as const;
const answer = (description: string) => ({
  description,
  content: { "application/json": { schema: ChromeSetting } },
});

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/settings/chrome",
    tags: ["settings"],
    operationId: "settings.chrome.get",
    summary: "The module that draws the company's own menu and bars in the office app",
    middleware: [requireScope(SCOPE.systemAdmin)],
    responses: { 200: answer("The module, and whether it is on") },
  }),
  auth,
);
const patchRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/settings/chrome",
    tags: ["settings"],
    operationId: "settings.chrome.update",
    summary: "Switch the company's own menu and bars off, or on again",
    description: "People see it within about five minutes, or when they next open the office app. Audited.",
    middleware: [requireScope(SCOPE.systemAdmin)],
    request: {
      body: {
        content: {
          "application/json": {
            schema: z.object({ on: z.boolean() }).strict().openapi("ChromeSettingUpdate"),
          },
        },
        required: true,
      },
    },
    responses: {
      200: answer("The module, after the change"),
      400: problemResponse("A value that is not true or false (validation)"),
      409: problemResponse("The company has no such module (no-chrome)"),
    },
  }),
  auth,
);

export function mountChromeRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const adminWrite = adminWriter(deps);

  app.openapi(getRoute, async (c) => {
    administrator(c);
    return c.json({ chrome: await getChrome(deps.db) }, 200);
  });

  app.openapi(patchRoute, async (c) => {
    const { on } = c.req.valid("json");
    const draft: AuditDraft = { target: null, detail: { on } };
    const entries = [{ command: "tenant chrome switch" as const, draft }];
    const chrome = await adminWrite(c, SCOPE.systemAdmin, entries, async (tx) => {
      const now = await switchChrome(tx, on);
      if (!now)
        throw new Problem(409, "no-chrome", "Conflict", "The company has no menu and bars of its own");
      return now;
    });
    forgetChrome();
    return c.json({ chrome }, 200);
  });
}
