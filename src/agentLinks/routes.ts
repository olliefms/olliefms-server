import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { PrincipalEnv } from "../core/auth/principal.js";
import type { AppDeps } from "../core/http/deps.js";
import { caller } from "../fleet/http.js";
import { problemResponse } from "../http/fields.js";
import { refuseIdempotencyKey } from "../http/idempotency.js";
import { payloadTooLargeResponse } from "../http/problemResponses.js";
import { conflict, forbidden, notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { endLink, keepLink, LINK_LIFE_MS, LINKS_EACH, openLink } from "./store.js";

// Where the MCP server keeps what the links it hands out stand for, so that any
// of its copies can open them (docs/operations/agents.md, "Links to files").

const SEALED_MAX = 64 * 1024;
const tags = ["agent links"];
// "Holds a secret" is what makes MCP servers from before this withhold it from
// agents, who could otherwise be talked into publishing something here.
const FOR = "For the MCP server, not for people or their agents. It holds a secret. ";

const params = z.object({
  name: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/, "must be 32 bytes as base64url")
    .openapi({ description: "Worked out from the link's secret, which stays in the link" }),
});
const sealed = z
  .string()
  .min(1)
  .max(SEALED_MAX)
  .regex(/^[A-Za-z0-9_-]+$/, "must be base64url")
  .openapi({ description: "Encrypted by the MCP server. This server can't read it" });
const expiresAt = z.string().datetime();

const keepRoute = classifyRoute(
  createRoute({
    method: "put",
    path: "/v1/agent-links/{name}",
    tags,
    operationId: "agentLinks.keep",
    summary: "Keep what a link stands for",
    middleware: [refuseIdempotencyKey("Sending the same request again keeps the same link")],
    description:
      `${FOR}Kept until the caller's access token ends, ${LINK_LIFE_MS / 60_000} minutes at most. ` +
      `A caller has ${LINKS_EACH} at a time; one more ends the oldest. Not recorded in the history.`,
    request: {
      params,
      body: {
        required: true,
        content: {
          "application/json": { schema: z.object({ sealed }).strict().openapi("AgentLinkKeep") },
        },
      },
    },
    responses: {
      200: {
        description: "Kept",
        content: { "application/json": { schema: z.object({ expiresAt }).openapi("AgentLinkKept") } },
      },
      400: problemResponse("An invalid field (validation)"),
      403: problemResponse("A truck device (forbidden)"),
      409: problemResponse("Somebody else has a link of this name (conflict)"),
      413: payloadTooLargeResponse("1 MiB"),
    },
  }),
  { kind: "authenticated" },
);

const openRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/agent-links/{name}",
    tags,
    operationId: "agentLinks.open",
    summary: "What a link stands for",
    description: `${FOR}Public: only whoever has the link knows the name, and only the link opens what it answers.`,
    request: { params },
    responses: {
      200: {
        description: "As it was kept",
        content: { "application/json": { schema: z.object({ sealed, expiresAt }).openapi("AgentLink") } },
      },
      400: problemResponse("Not a name (validation)"),
      404: problemResponse("No such link, or it has ended (not-found)"),
    },
  }),
  { kind: "public" },
);

const endRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/agent-links/{name}",
    tags,
    operationId: "agentLinks.end",
    summary: "End a link of the caller's",
    description: `${FOR}The answer is the same when there is none.`,
    request: { params },
    responses: {
      204: { description: "Ended" },
      400: problemResponse("Not a name (validation)"),
      403: problemResponse("A truck device (forbidden)"),
    },
  }),
  { kind: "authenticated" },
);

export function mountAgentLinkRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const person = (c: Context<PrincipalEnv>) => {
    const p = caller(c);
    if (p.kind === "device") throw forbidden("A truck device has no agent");
    return p;
  };

  app.openapi(keepRoute, async (c) => {
    const { principalId } = person(c);
    const until = c.get("caller")?.expiresAt ?? new Date(Date.now() + LINK_LIFE_MS);
    const link = { name: c.req.valid("param").name, ...c.req.valid("json"), principalId, until };
    const kept = await deps.db.transaction((tx) => keepLink(tx, link));
    if (!kept) throw conflict("Somebody else has a link of this name");
    return c.json({ expiresAt: kept.toISOString() }, 200);
  });

  app.openapi(openRoute, async (c) => {
    const found = await openLink(deps.db, c.req.valid("param").name);
    if (!found) throw notFound("This link has ended");
    c.header("cache-control", "no-store");
    return c.json({ sealed: found.sealed, expiresAt: found.expiresAt.toISOString() }, 200);
  });

  app.openapi(endRoute, async (c) => {
    const { principalId } = person(c);
    await endLink(deps.db, c.req.valid("param").name, principalId);
    return c.body(null, 204);
  });
}
