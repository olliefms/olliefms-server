import { writeFileSync } from "node:fs";
import { buildApp } from "../src/app.js";
import { DEFAULT_SCOPE_PREFIX } from "../src/core/auth/prefix.js";
import { createBuiltinAccounts } from "../src/idp/index.js";
import { stubBuiltinConfig } from "../src/idp/stubConfig.js";

// Not read from the environment: the committed document uses the default prefix
// and an example origin.
const config = stubBuiltinConfig(DEFAULT_SCOPE_PREFIX);
const app = buildApp({
  db: null as never,
  // Built-in mode, with nothing behind it: the document is built from what is mounted.
  builtin: createBuiltinAccounts({
    db: null as never,
    config,
    authServer: { handler: () => new Response() } as never,
  }),
  config,
  version: process.env.npm_package_version ?? "0.0.0",
  eventBus: { subscribe: () => () => {} } as never,
  notificationBus: { subscribe: () => () => {} } as never,
  driverProfileIdFor: async () => null,
});
const doc = await (await app.request("/openapi.json")).json();
writeFileSync("openapi.json", JSON.stringify(doc, null, 2));
console.log(`wrote openapi.json with ${Object.keys(doc.paths).length} paths`);
