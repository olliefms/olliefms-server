import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type AuditDraft, type AuditedCommand, apiActor, recordAudit, recordRefusal } from "../cli/audit.js";
import { assertStillHolds, currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn, signInRequired } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { problemResponse } from "../http/fields.js";
import { Problem } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { checkTheme, type ThemeGiven, ThemeRefused } from "./check.js";
import { THEME_PATH } from "./paths.js";
import { clearTheme, forgetTheme, getTheme, setTheme, themeFile } from "./store.js";

// A company's own theme over HTTP (docs/design/company-themes.md). Every route
// under /v1 needs system:admin; the theme's files are public on the company's
// own host, as its logo is. Writes are audited, never events.

const file = z.string().min(1).max(200);
const Weight = z
  .string()
  .regex(/^[1-9]\d{0,2}( [1-9]\d{0,2})?$/, 'must be a weight such as 400, or a range such as "300 900"');
const fields = {
  format: z.literal(1),
  name: z.string().min(1).max(60).openapi({ description: "What the theme is called, on the About screen" }),
  publisher: z.string().min(1).max(60).optional(),
  version: z.string().min(1).max(30).optional(),
  brand: z
    .object({
      name: z.string().min(1).max(40).optional().openapi({ description: "The company's name for the app" }),
      logo: file.optional().openapi({ description: "For light backgrounds, shown up to 180 by 40 pixels" }),
      logoDark: file.optional().openapi({ description: "For dark backgrounds" }),
      icon: file.optional().openapi({ description: "The browser tab's icon" }),
    })
    .strict()
    .optional(),
  font: z
    .object({
      family: z
        .string()
        .min(1)
        .max(40)
        .regex(/^[\p{L}\p{N} -]+$/u, "may hold letters, digits, spaces and hyphens only"),
      files: z
        .array(
          z
            .object({ src: file, weight: Weight.optional(), style: z.enum(["normal", "italic"]).optional() })
            .strict(),
        )
        .max(4)
        .optional(),
    })
    .strict()
    .optional(),
  radius: z.number().min(0).max(24).optional().openapi({ description: "How round corners are" }),
  density: z.enum(["comfortable", "compact"]).optional(),
  navigation: z.enum(["side", "top"]).optional().openapi({ description: "Where the menu is on a computer" }),
};
const ThemePut = z
  .object({
    theme: z.object(fields).strict().openapi("CompanyThemeGiven", {
      description:
        "The office app's theme format, version 1, less colors and brand.manifest. Each file is named as in files",
    }),
    files: z
      .record(z.string(), z.string())
      .default({})
      .openapi({
        description:
          "The theme's files by name, in base64: PNG or WebP images of at most 512 KB and 1024 pixels each way (no " +
          "SVG), and WOFF2 fonts of at most 512 KB. At most 2 MB together, and none that the theme doesn't name",
      }),
  })
  .strict()
  .openapi("CompanyThemePut");

export const CompanyTheme = z.object(fields).openapi("CompanyTheme", {
  description:
    "What the company's own theme sets, each file as a path on this server. What it leaves out is the app's own",
});
const ThemeOut = z
  .object({
    available: z
      .boolean()
      .openapi({ description: "Whether this server lets a company have a theme (COMPANY_THEMES)" }),
    theme: CompanyTheme.nullable(),
    updatedAt: z.string().datetime().nullable(),
  })
  .openapi("CompanyThemeSettings");

const mw = () => [requireScope(SCOPE.systemAdmin)];
const json = (schema: z.ZodTypeAny, description: string) => ({
  description,
  content: { "application/json": { schema } },
});
const def = <R extends Parameters<typeof createRoute>[0]>(cfg: R) =>
  classifyRoute(createRoute(cfg), { kind: "scoped", scopes: [SCOPE.systemAdmin] });

const getRoute = def({
  method: "get",
  path: THEME_PATH,
  tags: ["email"],
  operationId: "brand.theme",
  summary: "The company's own theme",
  middleware: mw(),
  responses: { 200: json(ThemeOut, "The theme, null when it has none") },
});
const putRoute = def({
  method: "put",
  path: THEME_PATH,
  tags: ["email"],
  operationId: "brand.themeSet",
  summary: "Set the company's own theme",
  description:
    "Replaces the whole theme, files and all. A theme is data: nothing in it is run. Its files are public. Audited.",
  middleware: mw(),
  request: { body: { content: { "application/json": { schema: ThemePut } }, required: true } },
  responses: {
    200: json(ThemeOut, "The theme"),
    400: problemResponse("A field or a file that can't be used (validation)"),
    409: problemResponse("This server doesn't let companies have themes (themes-off)"),
    413: problemResponse("More than 3 MiB (payload-too-large)"),
  },
});
const deleteRoute = def({
  method: "delete",
  path: THEME_PATH,
  tags: ["email"],
  operationId: "brand.themeRemove",
  summary: "Go back to the default look",
  description: "Removes the theme and its files. The logo and colors stay. Audited.",
  middleware: mw(),
  responses: { 204: { description: "Removed, or there was none" } },
});

const caller = (c: Context<PrincipalEnv>): SignedIn => {
  const p = c.get("principal");
  if (p.kind === "anonymous") throw signInRequired(c);
  return p;
};

export function mountThemeRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const available = deps.config.companyThemes;
  const out = async (db: Pick<Tx, "select"> = deps.db) => {
    const stored = await getTheme(db);
    return { available, theme: stored?.theme ?? null, updatedAt: stored?.updatedAt.toISOString() ?? null };
  };

  async function adminWrite<T>(
    c: Context<PrincipalEnv>,
    command: AuditedCommand,
    draft: AuditDraft,
    change: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    const p = caller(c);
    draft.detail.credentialKind = p.kind;
    const actor = apiActor(p);
    try {
      const done = await deps.db.transaction(
        async (tx) => {
          const current = await currentAuthority(tx, deps.builtin, p);
          assertStillHolds(current, SCOPE.systemAdmin, c.get("scopePrefix"));
          const result = await change(tx);
          await recordAudit(tx, command, draft, { result: "ok" }, actor);
          return result;
        },
        { isolationLevel: "read committed" },
      );
      forgetTheme();
      return done;
    } catch (err) {
      if (err instanceof Problem) await recordRefusal(deps.db, command, draft, err.slug, actor);
      throw err;
    }
  }

  app.openapi(getRoute, async (c) => {
    caller(c);
    return c.json(await out(), 200);
  });

  app.openapi(putRoute, async (c) => {
    const given = c.req.valid("json") as { theme: ThemeGiven; files: Record<string, string> };
    const draft: AuditDraft = { target: null, detail: { name: given.theme.name } };
    const result = await adminWrite(c, "brand theme set", draft, async (tx) => {
      if (!available)
        throw new Problem(
          409,
          "themes-off",
          "Conflict",
          "This server doesn't let companies have themes (COMPANY_THEMES)",
        );
      let checked: ReturnType<typeof checkTheme>;
      try {
        checked = checkTheme(given.theme, given.files);
      } catch (err) {
        if (err instanceof ThemeRefused) throw new Problem(400, "validation", "Bad Request", err.message);
        throw err;
      }
      draft.detail.files = checked.files.length;
      draft.detail.bytes = checked.files.reduce((sum, f) => sum + f.bytes.length, 0);
      await setTheme(tx, checked.theme, checked.files);
      return out(tx);
    });
    return c.json(result, 200);
  });

  app.openapi(deleteRoute, async (c) => {
    const draft: AuditDraft = { target: null, detail: {} };
    await adminWrite(c, "brand theme remove", draft, async (tx) => {
      draft.detail.changed = await clearTheme(tx);
    });
    return c.body(null, 204);
  });
}

const THEME_FILE = /^([0-9a-f]{64})\.(png|webp|woff2)$/;

// Public, on the company's own host: the page before sign-in needs them. The
// hash in the path makes each cacheable for ever.
export function mountThemeFiles(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const route = classifyRoute({ method: "get", path: "/brand/theme/{file}" }, { kind: "public" });
  app.get("/brand/theme/:file", async (c) => {
    const m = deps.config.companyThemes ? THEME_FILE.exec(c.req.param("file")) : null;
    const found = m?.[1] ? await themeFile(deps.db, m[1]) : null;
    if (!found) return c.body(null, 404);
    return c.body(new Uint8Array(found.bytes), 200, {
      "content-type": found.mediaType,
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
      "cross-origin-resource-policy": "cross-origin",
      // A browser asks for a font as a script on the page would.
      "access-control-allow-origin": "*",
    });
  });
  return route;
}
