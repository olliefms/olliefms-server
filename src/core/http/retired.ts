import type { OpenAPIHono } from "@hono/zod-openapi";
import { notFound } from "../../http/problems.js";
import { declareRoute } from "../../policy/credentials.js";
import type { PrincipalEnv } from "../auth/principal.js";

// The legacy session bearer's routes (/v1/auth/*: sign-in, sessions, passkey
// management), removed in #18. Every method answers 404 to every caller, in
// both modes, and points at the authorization server's discovery. Mounted
// before the body limits and the principal resolver: nothing is read,
// resolved, charged or provisioned. Never 401, which would send a client
// that still signs in here round a refresh loop.
export const RETIRED_PATHS = ["/v1/auth", "/v1/auth/*"] as const;

for (const path of RETIRED_PATHS) declareRoute("ALL", path, "open");

export function mountRetired(app: OpenAPIHono<PrincipalEnv>): void {
  for (const path of RETIRED_PATHS) {
    app.all(path, (c) =>
      notFound(
        `No route for ${c.req.method} ${c.req.path}. Sign in at the authorization server ` +
          "(see /.well-known/oauth-protected-resource).",
      ).respond(c),
    );
  }
}
