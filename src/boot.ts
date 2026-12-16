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
import { createModuleHost, type ModuleHost } from "./modules/host.js";
import { loadModules } from "./modules/load.js";
import { migrationsOf } from "./modules/manifest.js";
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
  opts: { builtin?: BuiltinAccounts; wake?: () => void; modules?: ModuleHost } = {},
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
    webhookHandler(db, { config: n }),
  );
  // The modules' own jobs and their event delivery, after the core's. A kind
  // claimed twice fails boot rather than leaving one handler unreachable.
  handlers.push(...(opts.modules?.jobHandlers() ?? []));
  const kinds = new Set<string>();
  for (const h of handlers) {
    if (kinds.has(h.kind)) throw new Error(`two job handlers claim the kind ${h.kind}`);
    kinds.add(h.kind);
  }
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

export async function boot(
  config: Config,
  version: string,
  opts: { importModule?: (specifier: string) => Promise<unknown> } = {},
) {
  // Modules first: one that does not load, or needs MODULES_SECRET_KEY when it
  // is not set, fails boot before anything is written.
  const modules = await loadModules(config.modules.sources, opts.importModule);
  const { db, pool } = createDb(config.databaseUrl);
  let wake = () => {};
  const host = createModuleHost({
    db,
    pool,
    modules,
    secretKey: config.modules.secretKey,
    wake: () => wake(),
  });
  // The core's migrations, then each module's in its own schema.
  await runMigrations(pool, migrationsOf(modules));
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
  // A state row for every loaded module; event delivery queued for those on.
  await host.prepare();
  if (modules.length) {
    console.log(`modules loaded: ${modules.map((m) => `${m.def.name} ${m.def.version}`).join(", ")}`);
  }
  // Positions older than POSITION_RETENTION_DAYS go at once and daily after.
  if (config.positions.retentionDays > 0) await queuePrune(db);
  // Document access log rows older than DOCUMENT_ACCESS_LOG_RETENTION_DAYS, likewise.
  if (config.documents.accessLogRetentionDays > 0) await queueAccessPrune(db);
  // Hourly, and daily: compliance notices and the notifications prune.
  await queueComplianceScan(db);
  await queueNotificationsPrune(db);
  const jobs = createJobRunner({
    db,
    handlers: jobHandlers(db, config, version, {
      ...(builtin ? { builtin } : {}),
      wake: () => wake(),
      modules: host,
    }),
    lanes: { delivery: config.jobDeliveryConcurrency },
  });
  wake = () => jobs.wake();
  const unwatch = host.watch(eventBus);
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
    modules: host,
  });
  return {
    app,
    db,
    pool,
    stop: async () => {
      unwatch();
      await jobs.stop();
      await eventBus.stop();
      await pool.end();
    },
  };
}
