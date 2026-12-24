import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { IssuerVerifier } from "../../src/core/auth/issuer.js";
import type { RateLimiter } from "../../src/core/http/limiter.js";
import { runMigrations } from "../../src/db/migrate.js";
import { driverProfileIdFor } from "../../src/drivers/store.js";
import { createEventBus } from "../../src/events/bus.js";
import { liveEventReader } from "../../src/events/names.js";
import type { DocumentFetcher } from "../../src/http/publicDocument.js";
import { type AuthServer, createAuthServer } from "../../src/idp/authServer.js";
import type { ProviderFetch } from "../../src/idp/companySignIn/oidc.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { createModuleHost, type ModuleHost } from "../../src/modules/host.js";
import { type LoadedModule, migrationsOf } from "../../src/modules/manifest.js";
import { startTestDb, type TestDb } from "./db.js";

export type TestApp = TestDb & {
  app: ReturnType<typeof buildApp>;
  // Built-in mode only: the authorization server at /idp.
  authServer: AuthServer | null;
  // Built-in mode only: the built-in accounts the app was built with.
  builtin: ReturnType<typeof createBuiltinAccounts> | undefined;
  config: ReturnType<typeof loadConfig>;
  eventBus: Awaited<ReturnType<typeof createEventBus>>;
  notificationBus: Awaited<ReturnType<typeof createEventBus>>["notifications"];
  // The module host, when the app was built with modules.
  modules: ModuleHost | undefined;
};

// @hono/node-server hands the app each request's socket as env.incoming, which
// is where getConnInfo reads the peer address. Pass this as app.request's env.
export const from = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });

export async function testApp(
  env: Record<string, string> = {},
  options: {
    sseHeartbeatMs?: number;
    // Aborted, it ends the app's streams, as a stopping server's do.
    stopping?: AbortSignal;
    driverProfileIdFor?: (userId: string) => Promise<string | null>;
    issuerVerifier?: IssuerVerifier;
    limiter?: RateLimiter;
    // How client metadata documents are fetched (IDP_CIMD).
    fetchDocument?: DocumentFetcher;
    // How companies' own sign-in servers are asked.
    fetchProvider?: ProviderFetch;
    // Loaded modules: their migrations run and the app gets a module host.
    modules?: readonly LoadedModule[];
  } = {},
): Promise<TestApp> {
  const t = await startTestDb();
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:3000",
    RP_ID: "localhost",
    // Off unless the test brings its own limiter: in-process requests have no
    // socket, so they would all share one bucket per class. A test can still
    // set either value.
    RATE_LIMIT: options.limiter ? "on" : "off",
    // Suites open many streams as one user, some left to the garbage
    // collector; the per-caller cap has its own test.
    STREAMS_PER_PRINCIPAL: "100",
    // Suggested miles and routes have their own tests.
    HIGHWAY_MAP: "off",
    ...env,
  });
  const authServer = config.oidc ? null : createAuthServer(t.db, config);
  // Built-in mode has the built-in identity provider; external mode never does.
  const builtin = authServer
    ? createBuiltinAccounts({
        db: t.db,
        config,
        authServer,
        ...(options.fetchDocument ? { fetchDocument: options.fetchDocument } : {}),
        ...(options.fetchProvider ? { fetchProvider: options.fetchProvider } : {}),
      })
    : undefined;
  const eventBus = await createEventBus(t.db, t.pool, liveEventReader({ db: t.db, builtin }));
  let modules: ModuleHost | undefined;
  if (options.modules) {
    await runMigrations(t.pool, migrationsOf(options.modules));
    modules = createModuleHost({
      db: t.db,
      modules: options.modules,
      secretKey: config.modules.secretKey,
    });
    await modules.prepare();
  }
  const app = buildApp({
    db: t.db,
    ...(builtin ? { builtin } : {}),
    config,
    version: "test",
    driverProfileIdFor:
      options.driverProfileIdFor ?? ((principalId) => driverProfileIdFor(t.db, principalId)),
    eventBus,
    notificationBus: eventBus.notifications,
    ...(options.sseHeartbeatMs !== undefined ? { sseHeartbeatMs: options.sseHeartbeatMs } : {}),
    ...(options.stopping ? { stopping: options.stopping } : {}),
    ...(options.issuerVerifier ? { issuerVerifier: options.issuerVerifier } : {}),
    ...(options.limiter ? { limiter: options.limiter } : {}),
    ...(modules ? { modules } : {}),
  });
  return {
    ...t,
    app,
    authServer,
    builtin,
    config,
    eventBus,
    notificationBus: eventBus.notifications,
    modules,
    stop: async () => {
      await eventBus.stop();
      await t.stop();
    },
  };
}
