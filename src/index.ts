import { serve } from "@hono/node-server";
import { buildApp } from "./app.js";
import { createAuth } from "./auth/betterAuth.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";

const config = loadConfig(process.env);
const { db } = createDb(config.databaseUrl);
const auth = createAuth(db, config);

serve({ fetch: buildApp({ db, auth, config }).fetch, port: config.port }, () =>
  console.log(`olliefms-server listening on ${config.port}`),
);
