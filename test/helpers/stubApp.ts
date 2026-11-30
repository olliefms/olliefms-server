import { buildApp } from "../../src/app.js";
import { DEFAULT_SCOPE_PREFIX } from "../../src/core/auth/prefix.js";

// The real router with nothing behind it, for routes that touch no database.
export function stubApp(scopePrefix: string = DEFAULT_SCOPE_PREFIX) {
  return buildApp({
    db: null as never,
    auth: { handler: () => new Response() } as never,
    config: { scopePrefix } as never,
    version: "test",
    eventBus: { subscribe: () => () => {} } as never,
    issueSession: async () => "",
    driverProfileIdFor: async () => null,
  });
}
