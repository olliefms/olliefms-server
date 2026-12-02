import { buildApp } from "../../src/app.js";
import { DEFAULT_SCOPE_PREFIX } from "../../src/core/auth/prefix.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { stubBuiltinConfig } from "../../src/idp/stubConfig.js";

// The real router with nothing behind it, for routes that touch no database.
export function stubApp(scopePrefix: string = DEFAULT_SCOPE_PREFIX) {
  const config = stubBuiltinConfig(scopePrefix);
  return buildApp({
    db: null as never,
    builtin: createBuiltinAccounts({
      db: null as never,
      config,
      authServer: { handler: () => new Response() } as never,
    }),
    config,
    version: "test",
    eventBus: { subscribe: () => () => {} } as never,
    notificationBus: { subscribe: () => () => {} } as never,
    driverProfileIdFor: async () => null,
  });
}
