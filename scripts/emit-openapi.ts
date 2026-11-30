import { writeFileSync } from "node:fs";
import { buildApp } from "../src/app.js";
import { DEFAULT_SCOPE_PREFIX } from "../src/core/auth/prefix.js";

const app = buildApp({
  db: null as never,
  auth: { handler: () => new Response() } as never,
  // Not read from the environment: the committed document uses the default prefix.
  config: { scopePrefix: DEFAULT_SCOPE_PREFIX } as never,
  version: process.env.npm_package_version ?? "0.0.0",
  eventBus: { subscribe: () => () => {} } as never,
  issueSession: async () => "",
  driverProfileIdFor: async () => null,
});
const doc = await (await app.request("/openapi.json")).json();
writeFileSync("openapi.json", JSON.stringify(doc, null, 2));
console.log(`wrote openapi.json with ${Object.keys(doc.paths).length} paths`);
