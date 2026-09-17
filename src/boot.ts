import { buildApp } from "./app.js";
import { createAuth, createSessionIssuer } from "./auth/betterAuth.js";
import type { Config } from "./config.js";
import { createDb } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { getSetting, setSetting } from "./db/schema/settings.js";
import { createEventBus } from "./events/bus.js";
import { MemoryHotState } from "./hotstate/memory.js";
import { uuidv7 } from "./ids.js";

export async function boot(config: Config, version: string) {
  const { db, pool } = createDb(config.databaseUrl);
  await runMigrations(db);
  if (!(await getSetting(db, "install_id"))) await setSetting(db, "install_id", uuidv7());
  const auth = createAuth(db, config);
  const eventBus = await createEventBus(db, pool);
  const app = buildApp({
    db,
    auth,
    config,
    version,
    eventBus,
    hotState: new MemoryHotState(),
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
