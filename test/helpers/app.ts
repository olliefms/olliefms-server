import { buildApp } from "../../src/app.js";
import { createAuth, createSessionIssuer } from "../../src/auth/betterAuth.js";
import { loadConfig } from "../../src/config.js";
import { startTestDb, type TestDb } from "./db.js";

export type TestApp = TestDb & {
  app: ReturnType<typeof buildApp>;
  auth: ReturnType<typeof createAuth>;
  config: ReturnType<typeof loadConfig>;
};

export async function testApp(): Promise<TestApp> {
  const t = await startTestDb();
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:3000",
    RP_ID: "localhost",
    RP_ORIGIN: "http://localhost:3000",
  });
  const auth = createAuth(t.db, config);
  const app = buildApp({
    db: t.db,
    auth,
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    issueSession: createSessionIssuer(auth, t.db),
  });
  return { ...t, app, auth, config };
}
