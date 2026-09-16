import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import type { AppDeps } from "../app.js";
import { session as sessionTable } from "../db/schema/index.js";
import { forbidden, unauthorized } from "../http/problems.js";
import type { PrincipalEnv } from "./principal.js";
import { narrowRoles, ROLES, type Role } from "./roles.js";

const Body = z.object({
  username: z.string().min(3).max(64),
  password: z.string().min(1),
  roles: z.array(z.enum(ROLES)).optional(),
});
const Reply = z.object({
  token: z.string(),
  user: z.object({ id: z.string(), username: z.string(), roles: z.array(z.enum(ROLES)) }),
  scopedDown: z.boolean(),
});

export const signInRoute = createRoute({
  method: "post",
  path: "/v1/auth/sign-in",
  tags: ["auth"],
  operationId: "auth.signIn",
  request: { body: { content: { "application/json": { schema: Body } } } },
  responses: { 200: { description: "Signed in", content: { "application/json": { schema: Reply } } } },
});

export function signInHandler(deps: AppDeps): RouteHandler<typeof signInRoute, PrincipalEnv> {
  return async (c) => {
    const { username, password, roles } = c.req.valid("json");
    const result = await deps.auth.api
      .signInUsername({ body: { username, password }, asResponse: false })
      .catch(() => null);
    if (!result?.token || !result.user) throw unauthorized("Invalid username or password");
    const have = (result.user as unknown as { roles: Role[] }).roles;
    const narrowed = narrowRoles(have, roles);
    if ("deny" in narrowed) throw forbidden("Requested roles are not held by this user");
    if (roles !== undefined) {
      await deps.db.update(sessionTable).set({ roles: narrowed }).where(eq(sessionTable.token, result.token));
    }
    return c.json({
      token: result.token,
      user: { id: result.user.id, username, roles: narrowed },
      scopedDown: roles !== undefined,
    });
  };
}
