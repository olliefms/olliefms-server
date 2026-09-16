import { createRequire } from "node:module";
import { serve } from "@hono/node-server";
import { buildApp } from "./app.js";
import { createAuth, createSessionIssuer } from "./auth/betterAuth.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { createEventBus } from "./events/bus.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

const config = loadConfig(process.env);
const { db, pool } = createDb(config.databaseUrl);
const auth = createAuth(db, config);
const eventBus = await createEventBus(db, pool);

serve(
  {
    fetch: buildApp({
      db,
      auth,
      config,
      version,
      driverProfileIdFor: async () => null,
      issueSession: createSessionIssuer(auth, db),
      eventBus,
    }).fetch,
    port: config.port,
  },
  () => console.log(`olliefms-server listening on ${config.port}`),
);
