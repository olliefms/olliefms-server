import { loadConfig } from "../src/config.js";
import { createDb } from "../src/db/client.js";
import { createAccountStore } from "../src/idp/accountStore.js";
import { createAuthServer } from "../src/idp/authServer.js";

const config = loadConfig({
  DATABASE_URL: "postgres://olliefms:olliefms@localhost:5432/olliefms",
  AUTH_SECRET: "t".repeat(40),
  PUBLIC_BASE_URL: "http://localhost:3000",
  RP_ID: "localhost",
});
const { db } = createDb(config.databaseUrl);

// The account store (users, accounts; never mounted). The authorization
// server's tables (src/db/schema/auth.ts session, verification, passkey and
// src/db/schema/idp.ts) come from the second instance: generate with
// `--config scripts/better-auth-cli-config.ts` and export authServer as auth.
export const auth = createAccountStore(db, config);
export const authServer = createAuthServer(db, config);
