import { buildApp } from "./app.js";
import type { Config } from "./config.js";
import type { BuiltinAccounts } from "./core/auth/builtin.js";
import { bootstrapIgnored } from "./core/auth/provisioning.js";
import { limitWarnings } from "./core/http/clientAddress.js";
import { createDb, type Db } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { getSetting, settings } from "./db/schema/settings.js";
import { accessPruneHandler, queueAccessPrune } from "./documents/prune.js";
import { driverProfileIdFor } from "./drivers/store.js";
import { createEventBus } from "./events/bus.js";
import { facilityGeocodeHandler } from "./facilities/geocode.js";
import { defaultGeocoder } from "./geocoding/geocoder.js";
import { uuidv7 } from "./ids.js";
import { createJobRunner, type JobHandler } from "./jobs/runner.js";
import { fanoutHandler } from "./notifications/fanout.js";
import {
  complianceScanHandler,
  notificationsPruneHandler,
  queueComplianceScan,
  queueNotificationsPrune,
} from "./notifications/jobs.js";
import { geofenceHandler } from "./positions/geofence.js";
import { pruneHandler, queuePrune } from "./positions/prune.js";
import { pushHandler } from "./push/deliver.js";
import { webhookHandler } from "./webhooks/deliver.js";

// Every kind of background job this server runs. A kind left out (geocoding
// off) is not claimed: its jobs wait in the table until it is on again.
export function jobHandlers(
  db: Db,
  config: Config,
  version: string,
  opts: { builtin?: BuiltinAccounts; wake?: () => void } = {},
): JobHandler[] {
  const handlers: JobHandler[] = [];
  if (config.geocoding) handlers.push(facilityGeocodeHandler(db, defaultGeocoder(config.geocoding, version)));
  const n = config.notifications;
  const builtin = opts.builtin;
  handlers.push(
    geofenceHandler(db, config.positions),
    pruneHandler(db, config.positions),
    accessPruneHandler(db, config.documents),
    fanoutHandler(db, {
      config: n,
      ...(builtin ? { entitlement: (tx, id) => builtin.entitlement(tx, id) } : {}),
      ...(opts.wake ? { wake: opts.wake } : {}),
    }),
    complianceScanHandler(db, n, opts.wake),
    notificationsPruneHandler(db, n),
    pushHandler(db, n),
    webhookHandler(db, {
      config: n,
      ...(builtin ? { entitlement: (tx, id) => builtin.entitlement(tx, id) } : {}),
    }),
  );
  return handlers;
}

// Set once. Insert-if-absent, so instances booting together agree on one id
// and none overwrites an id another has already read.
export async function ensureInstallId(db: Db): Promise<string> {
  await db.insert(settings).values({ key: "install_id", value: uuidv7() }).onConflictDoNothing();
  const id = await getSetting<string>(db, "install_id");
  if (!id) throw new Error("install_id is missing after seeding");
  return id;
}

// The built-in identity provider, in built-in mode (OIDC_ISSUER unset) only. The
// module is imported here and nowhere else in the server, so in external mode
// neither it nor better-auth is ever loaded. A failed import fails boot, and so
// does a failed check of its own (a signing key it cannot use).
export async function loadBuiltinAccounts(db: Db, config: Config): Promise<BuiltinAccounts | undefined> {
  if (config.oidc) return undefined;
  // biome-ignore lint/style/noRestrictedImports: a composition root, built-in mode only
  const { createBuiltinAccounts } = await import("./idp/index.js");
  const builtin = createBuiltinAccounts({ db, config });
  await builtin.prepare();
  return builtin;
}

export async function boot(config: Config, version: string) {
  const { db, pool } = createDb(config.databaseUrl);
  await runMigrations(pool);
  await ensureInstallId(db);
  // A read only. The subject itself is never logged.
  if (await bootstrapIgnored(db, config.provisioning)) {
    console.log("OIDC_BOOTSTRAP_SUBJECT is ignored: a user or service principal already exists");
  }
  const builtin = await loadBuiltinAccounts(db, config);
  // Proxy trust and RATE_LIMIT, said once, for the sign-in limiter and the
  // per-network limits alike.
  for (const line of limitWarnings(config)) {
    if (line.level === "warn") console.warn(line.message);
    else console.log(line.message);
  }
  const eventBus = await createEventBus(db, pool);
  // Positions older than POSITION_RETENTION_DAYS go at once and daily after.
  if (config.positions.retentionDays > 0) await queuePrune(db);
  // Document access log rows older than DOCUMENT_ACCESS_LOG_RETENTION_DAYS, likewise.
  if (config.documents.accessLogRetentionDays > 0) await queueAccessPrune(db);
  // Hourly, and daily: compliance notices and the notifications prune.
  await queueComplianceScan(db);
  await queueNotificationsPrune(db);
  let wake = () => {};
  const jobs = createJobRunner({
    db,
    handlers: jobHandlers(db, config, version, { ...(builtin ? { builtin } : {}), wake: () => wake() }),
    lanes: { delivery: config.jobDeliveryConcurrency },
  });
  wake = () => jobs.wake();
  if (config.jobs) jobs.start();
  const app = buildApp({
    db,
    ...(builtin ? { builtin } : {}),
    config,
    version,
    eventBus,
    notificationBus: eventBus.notifications,
    driverProfileIdFor: (principalId) => driverProfileIdFor(db, principalId),
    jobs,
  });
  return {
    app,
    db,
    pool,
    stop: async () => {
      await jobs.stop();
      await eventBus.stop();
      await pool.end();
    },
  };
}
