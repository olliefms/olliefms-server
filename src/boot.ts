import { buildApp } from "./app.js";
import { createAuth, createSessionIssuer } from "./auth/betterAuth.js";
import type { Config } from "./config.js";
import { bootstrapIgnored } from "./core/auth/provisioning.js";
import { createDb, type Db } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { getSetting, settings } from "./db/schema/settings.js";
import { createEventBus } from "./events/bus.js";
import { uuidv7 } from "./ids.js";

// Set once. Insert-if-absent, so instances booting together agree on one id
// and none overwrites an id another has already read.
export async function ensureInstallId(db: Db): Promise<string> {
  await db.insert(settings).values({ key: "install_id", value: uuidv7() }).onConflictDoNothing();
  const id = await getSetting<string>(db, "install_id");
  if (!id) throw new Error("install_id is missing after seeding");
  return id;
}

export async function boot(config: Config, version: string) {
  const { db, pool } = createDb(config.databaseUrl);
  await runMigrations(pool);
  await ensureInstallId(db);
  // A read only. The subject itself is never logged.
  if (await bootstrapIgnored(db, config.provisioning)) {
    console.log("OIDC_BOOTSTRAP_SUBJECT is ignored: a user or service principal already exists");
  }
  const auth = createAuth(db, config);
  const eventBus = await createEventBus(db, pool);
  const app = buildApp({
    db,
    auth,
    config,
    version,
    eventBus,
    issueSession: createSessionIssuer(auth, db),
    driverProfileIdFor: async () => null,
  });
  return {
    app,
    db,
    pool,
    stop: async () => {
      await eventBus.stop();
      await pool.end();
    },
  };
}
