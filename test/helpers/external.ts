import { type AppDeps, buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { principal as principalTable } from "../../src/db/schema/index.js";
import type { TestApp } from "./app.js";

export type ExternalApp = ReturnType<typeof buildApp>;
export const EXTERNAL_RESOURCE = "http://localhost:3000";

// An app in external mode on the test database, trusting issuer. Several may
// share one database, each with its own settings.
export function externalApp(
  t: Pick<TestApp, "url" | "db" | "eventBus" | "notificationBus">,
  issuer: string,
  env: Record<string, string> = {},
  options: Partial<
    Pick<AppDeps, "db" | "driverProfileIdFor" | "sseHeartbeatMs" | "userinfo" | "limiter">
  > = {},
): ExternalApp {
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: EXTERNAL_RESOURCE,
    RP_ID: "localhost",
    OIDC_ISSUER: issuer,
    RATE_LIMIT: "off",
    ...env,
  });
  return buildApp({
    db: t.db,
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: t.eventBus,
    notificationBus: t.notificationBus,
    ...options,
  });
}

// A principal registered ahead of its first token, as an operator would.
export async function provision(
  t: Pick<TestApp, "db">,
  issuer: string,
  subject: string,
  over: Partial<typeof principalTable.$inferInsert> = {},
): Promise<string> {
  const [row] = await t.db
    .insert(principalTable)
    .values({ kind: "user", issuer, subject, status: "active", displayName: subject, ...over })
    .returning({ id: principalTable.id });
  if (!row) throw new Error("no principal");
  return row.id;
}
