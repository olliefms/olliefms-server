import type { OpenAPIHono } from "@hono/zod-openapi";
import { createRoute, z } from "@hono/zod-openapi";
import type { AppDeps } from "../app.js";
import { forbidden, notFound, unauthorized } from "../http/problems.js";
import { type PrincipalEnv, requireUser } from "./principal.js";
import { hasScope } from "./roles.js";

const CreateBody = z.object({
  name: z.string().min(1).max(80),
  scopes: z.array(z.string().regex(/^[a-z-]+:([a-z-]+|\*)$|^\*$/)).optional(),
  expiresInDays: z.number().int().min(1).max(3650).optional(),
});
const Created = z.object({ id: z.string(), key: z.string(), prefix: z.string(), name: z.string() });

export const createApiKeyRoute = createRoute({
  method: "post",
  path: "/v1/users/{id}/api-keys",
  tags: ["auth"],
  operationId: "apiKeys.create",
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: CreateBody } } },
  },
  responses: { 201: { description: "Created", content: { "application/json": { schema: Created } } } },
});

function assertSelfOrManager(
  c: { get: (k: "principal") => PrincipalEnv["Variables"]["principal"] },
  userId: string,
) {
  const p = c.get("principal");
  if (p.kind === "device" || p.kind === "anonymous") throw unauthorized();
  if (p.userId !== userId && !p.scopes.includes("*")) throw forbidden();
  return p;
}

export function mountApiKeys(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.use("/v1/users/:id/api-keys", requireUser());
  app.use("/v1/users/:id/api-keys/*", requireUser());

  app.openapi(createApiKeyRoute, async (c) => {
    const { id: userId } = c.req.valid("param");
    const p = assertSelfOrManager(c, userId);
    const body = c.req.valid("json");
    if (body.scopes?.some((s) => !hasScope(p.scopes, s)))
      throw forbidden("A key cannot exceed its owner's scopes");
    const created = await deps.auth.api.createApiKey({
      body: {
        name: body.name,
        userId,
        expiresIn: body.expiresInDays ? body.expiresInDays * 86_400 : undefined,
        metadata: body.scopes ? { scopes: body.scopes } : undefined,
      },
    });
    return c.json(
      { id: created.id, key: created.key, prefix: created.key.slice(0, 12), name: body.name },
      201,
    );
  });

  app.get("/v1/users/:id/api-keys", async (c) => {
    const userId = c.req.param("id");
    assertSelfOrManager(c, userId);
    const result = await deps.auth.api
      .listApiKeys({ headers: c.req.raw.headers })
      .catch(() => ({ apiKeys: [] as Array<Record<string, unknown>> }));
    const keys = result.apiKeys as Array<{
      id: string;
      name: string | null;
      start: string | null;
      createdAt: Date;
      expiresAt: Date | null;
      lastRequest: Date | null;
    }>;
    return c.json({
      items: keys.map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.start,
        createdAt: k.createdAt,
        expiresAt: k.expiresAt,
        lastUsedAt: k.lastRequest,
      })),
    });
  });

  app.delete("/v1/users/:id/api-keys/:keyId", async (c) => {
    const { id: userId, keyId } = c.req.param();
    assertSelfOrManager(c, userId);
    const ok = await deps.auth.api
      .deleteApiKey({ headers: c.req.raw.headers, body: { keyId } })
      .then(() => true)
      .catch(() => false);
    if (!ok) throw notFound("API key not found");
    return c.body(null, 204);
  });
}
