import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { IssuerVerifier } from "../../src/core/auth/issuer.js";
import type { RateLimiter } from "../../src/core/http/limiter.js";
import { createEventBus } from "../../src/events/bus.js";
import { type AuthServer, createAuthServer } from "../../src/idp/authServer.js";
import { createAuth } from "../../src/idp/betterAuth.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { startTestDb, type TestDb } from "./db.js";

export type TestApp = TestDb & {
  app: ReturnType<typeof buildApp>;
  auth: ReturnType<typeof createAuth>;
  // Built-in mode only: the authorization server at /idp.
  authServer: AuthServer | null;
  config: ReturnType<typeof loadConfig>;
  eventBus: Awaited<ReturnType<typeof createEventBus>>;
};

// @hono/node-server hands the app each request's socket as env.incoming, which
// is where getConnInfo reads the peer address. Pass this as app.request's env.
export const from = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });

export async function testApp(
  env: Record<string, string> = {},
  options: {
    sseHeartbeatMs?: number;
    driverProfileIdFor?: (userId: string) => Promise<string | null>;
    issuerVerifier?: IssuerVerifier;
    limiter?: RateLimiter;
  } = {},
): Promise<TestApp> {
  const t = await startTestDb();
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:3000",
    RP_ID: "localhost",
    RP_ORIGIN: "http://localhost:3000",
    ...env,
  });
  const auth = createAuth(t.db, config);
  const authServer = config.oidc ? null : createAuthServer(t.db, config);
  const eventBus = await createEventBus(t.db, t.pool);
  // Built-in mode has the built-in identity provider; external mode never does.
  const builtin = authServer ? createBuiltinAccounts({ db: t.db, config, auth, authServer }) : undefined;
  const app = buildApp({
    db: t.db,
    ...(builtin ? { builtin } : {}),
    config,
    version: "test",
    driverProfileIdFor: options.driverProfileIdFor ?? (async () => null),
    eventBus,
    ...(options.sseHeartbeatMs !== undefined ? { sseHeartbeatMs: options.sseHeartbeatMs } : {}),
    ...(options.issuerVerifier ? { issuerVerifier: options.issuerVerifier } : {}),
    ...(options.limiter ? { limiter: options.limiter } : {}),
  });
  return {
    ...t,
    app,
    auth,
    authServer,
    config,
    eventBus,
    stop: async () => {
      await eventBus.stop();
      await t.stop();
    },
  };
}
