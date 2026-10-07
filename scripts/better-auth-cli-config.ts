import { createAuth } from "../src/auth/betterAuth.js";
import { loadConfig } from "../src/config.js";
import { createDb } from "../src/db/client.js";

const config = loadConfig({
  DATABASE_URL: "postgres://olliefms:olliefms@localhost:5432/olliefms",
  AUTH_SECRET: "t".repeat(40),
  PUBLIC_BASE_URL: "http://localhost:3000",
  RP_ID: "localhost",
  RP_ORIGIN: "http://localhost:3000",
});
const { db } = createDb(config.databaseUrl);

export const auth = createAuth(db, config);
