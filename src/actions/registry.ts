import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { toWire } from "../core/auth/prefix.js";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import type { AppDeps } from "../core/http/deps.js";
import { replayOrRun } from "../http/idempotency.js";
import { IDEMPOTENT_SENTENCE } from "../http/openapiContract.js";
import { payloadTooLargeResponse } from "../http/problemResponses.js";
import { forbidden, notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { present } from "../policy/present.js";
import { isDeny } from "../policy/types.js";
import type { ActionDefinition } from "./types.js";

const registry = new Map<string, ActionDefinition<object, unknown, unknown>>();

export const capabilityName = (a: { resource: string; name: string }) => `${a.resource}.${a.name}`;
export const actionPath = (a: { resource: string; name: string }) => `/v1/${a.resource}/{id}/${a.name}`;

export function registerAction<Row extends object, In, Out>(def: ActionDefinition<Row, In, Out>) {
  const key = capabilityName(def);
  if (registry.has(key)) throw new Error(`Action ${key} already registered`);
  registry.set(key, def as unknown as ActionDefinition<object, unknown, unknown>);
}

export const listActions = () => [...registry.values()];
export const resetRegistry = () => registry.clear();

export function mcpDescriptors(scopePrefix: string) {
  return listActions().map((a) => ({
    name: a.mcp.name,
    description: a.mcp.description,
    aliases: a.mcp.aliases ?? [],
    capability: capabilityName(a),
    path: actionPath(a),
    scope: toWire(a.scope, scopePrefix),
    inputSchema: z.toJSONSchema(a.input, { io: "input", unrepresentable: "any" }),
  }));
}

export function mountActions(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const { db, ...handlerDeps } = deps;
  for (const a of listActions()) {
    const route = classifyRoute(
      createRoute({
        method: "post",
        path: actionPath(a),
        tags: [a.resource],
        operationId: capabilityName(a),
        summary: a.summary,
        description: IDEMPOTENT_SENTENCE,
        middleware: [requireScope(a.scope)],
        request: {
          params: z.object({ id: z.string() }),
          body: {
            content: {
              "application/json": {
                schema: a.input instanceof z.ZodObject ? a.input.strict() : (a.input as z.ZodTypeAny),
              },
            },
          },
        },
        responses: {
          200: {
            description: "Updated",
            content: { "application/json": { schema: a.output as z.ZodTypeAny } },
          },
          413: payloadTooLargeResponse("1 MiB"),
        },
      }),
      { kind: "scoped", scopes: [a.scope] },
    );
    app.openapi(route, async (c) => {
      const principal = c.get("principal");
      const { id } = c.req.valid("param");
      const input = c.req.valid("json");
      const { status, body } = await replayOrRun(
        db,
        c.req.header("idempotency-key"),
        principal,
        "POST",
        c.req.path,
        // replayOrRun owns the transaction so the recorded response commits with the action.
        async (tx) => {
          const ctx = { tx, principal, deps: handlerDeps, now: new Date() };
          const row = await a.load(ctx, id);
          if (!row || !a.policy.canRead(principal, row)) throw notFound(`${a.resource} ${id} not found`);
          const verdict = a.policy.canAct(principal, a.name, row);
          if (isDeny(verdict)) throw forbidden(verdict.deny);
          const updated = await a.handler(ctx, row, input);
          return { status: 200, body: present(updated, a.policy.fieldMask(principal)) };
        },
      );
      return c.json(body as Record<string, unknown>, status as 200);
    });
  }
}
