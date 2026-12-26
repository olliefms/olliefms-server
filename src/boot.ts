import { setMaxListeners } from "node:events";
import { accountingTickHandler, queueAccountingTick } from "./accounting/job.js";
import { buildApp } from "./app.js";
import type { Config } from "./config.js";
import type { BuiltinAccounts } from "./core/auth/builtin.js";
import { appsPruneHandler, queueAppsPrune } from "./core/auth/companyAppsPrune.js";
import { bootstrapIgnored } from "./core/auth/provisioning.js";
import { limitWarnings } from "./core/http/clientAddress.js";
import { PostgresRateLimiter } from "./core/http/pgLimiter.js";
import { createDb, type Db, surviveDrops } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { getSetting, settings } from "./db/schema/settings.js";
import { demoHandlers, queueDemoDrive, queueDemoSpares, queueDemoSweep } from "./demo/jobs.js";
import { blobStoreFor } from "./documents/blobStore.js";
import { accessPruneHandler, queueAccessPrune } from "./documents/prune.js";
import { driverProfileIdFor } from "./drivers/store.js";
import { emailHandler, emailPruneHandler, queueEmailPrune } from "./email/send.js";
import { createEventBus } from "./events/bus.js";
import { liveEventReader } from "./events/names.js";
import { endDownloads } from "./export/body.js";
import { facilityGeocodeHandler } from "./facilities/geocode.js";
import { factoringHandlers } from "./factoring/backend.js";
import { defaultGeocoder } from "./geocoding/geocoder.js";
import { townGeocoder } from "./geocoding/towns.js";
import { uuidv7 } from "./ids.js";
import { iftaDistanceHandler } from "./ifta/job.js";
import { createJobRunner, type JobHandler } from "./jobs/runner.js";
import { createModuleHost, type ModuleHost } from "./modules/host.js";
import { loadModules } from "./modules/load.js";
import { migrationsOf } from "./modules/manifest.js";
import type { Entitlement } from "./notifications/audience.js";
import { fanoutHandler } from "./notifications/fanout.js";
import {
  complianceScanHandler,
  notificationsPruneHandler,
  queueComplianceScan,
  queueNotificationsPrune,
} from "./notifications/jobs.js";
import { perDiemCountHandler } from "./perDiem/count.js";
import { geofenceHandler } from "./positions/geofence.js";
import { pruneHandler, queuePrune } from "./positions/prune.js";
import { pushHandler } from "./push/deliver.js";
import { ownMap } from "./routing/highways.js";
import {
  demoRouteHandlers,
  fillHandler,
  queueRouteTick,
  routeHandler,
  routeTickHandler,
  standInHandler,
} from "./routing/job.js";
import { truckRouter } from "./routing/provider.js";
import { DEFAULT_TENANT_ID, runInTenant, setFallbackTenant } from "./tenancy/context.js";
import { deletionNoticesHandler, queueDeletionNotices } from "./tenancy/deletionNotices.js";
import { forgetGoneTenants } from "./tenancy/gone.js";
import { moduleTenancy, singleTenant } from "./tenancy/provider.js";
import { BYPASS_REFUSAL, BYPASS_WARNING, rowSecurityBypassed } from "./tenancy/rls.js";
import { setInstanceTunablesFrom } from "./tenancy/settings.js";
import { trackingVerifyHandler } from "./tracking/signup.js";
import { queueTrackingTick, trackingTickHandler } from "./tracking/updates.js";
import { trackingWebhookHandler } from "./tracking/webhooks.js";
import { planHandler } from "./trips/planJob.js";
import { measureHandler, queueMeasureAtBoot } from "./usage/measure.js";
import { startMeter } from "./usage/meter.js";
import {
  queueUploadPrune,
  sweepHandler,
  uploadPruneHandler,
  runHandler as v2RunHandler,
} from "./v2import/jobs.js";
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
  if (config.geocoding)
    handlers.push(facilityGeocodeHandler(db, defaultGeocoder(config.geocoding, version), townGeocoder));
  if (config.routing) {
    const router = truckRouter(config.routing, `olliefms-server/${version}`);
    const standIn = config.routing.provider !== "highways" && config.routing.standIn ? ownMap : undefined;
    handlers.push(
      routeHandler(db, router, { standIn }),
      ...demoRouteHandlers(db, ownMap),
      fillHandler(db, router.provider),
      routeTickHandler(db, router.provider, { wake: opts.wake, standIn: standIn !== undefined }),
    );
    if (standIn) handlers.push(standInHandler(db, router.provider, standIn));
  }
  const n = config.notifications;
  const builtin = opts.builtin;
  const entitlement: Entitlement | undefined = builtin && ((tx, id) => builtin.entitlement(tx, id));
  handlers.push(
    planHandler(db, opts.wake),
    ...demoHandlers(db, config, builtin?.visitorAccounts, opts.wake),
    geofenceHandler(db, config.positions),
    pruneHandler(db, config.positions),
    accessPruneHandler(db, config.documents),
    measureHandler(db),
    appsPruneHandler(db),
    fanoutHandler(db, {
      config: n,
      ...(entitlement ? { entitlement } : {}),
      ...(opts.wake ? { wake: opts.wake } : {}),
    }),
    complianceScanHandler(db, n, opts.wake),
    iftaDistanceHandler(db),
    perDiemCountHandler(db, config.positions.retentionDays),
    notificationsPruneHandler(db, n),
    pushHandler(db, n, undefined, entitlement),
    webhookHandler(db, { config: n, ...(entitlement ? { entitlement } : {}) }),
    emailHandler(db, { config, blobs: blobStoreFor(config.documents) }),
    emailPruneHandler(db, config),
    deletionNoticesHandler(db, { config, builtin }, opts.wake),
    trackingTickHandler(db, { config, ...(opts.wake ? { wake: opts.wake } : {}) }),
    trackingWebhookHandler(db, { config }),
    accountingTickHandler(db),
    trackingVerifyHandler(db, { config }),
    v2RunHandler(db, config, blobStoreFor(config.documents)),
    sweepHandler(db, blobStoreFor(config.documents)),
    uploadPruneHandler(db),
    ...factoringHandlers(db, { modules: opts.modules, blobs: blobStoreFor(config.documents) }),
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

// How often this process drops what it keeps of demos that are gone.
const FORGET_EVERY_MS = 10 * 60_000;

export async function boot(
  config: Config,
  version: string,
  opts: { importModule?: (specifier: string) => Promise<unknown> } = {},
) {
  // Modules first: one that does not load, or needs MODULES_SECRET_KEY when it
  // is not set, fails boot before anything is written.
  const modules = await loadModules(config.modules.sources, opts.importModule);
  // A module may provide the tenancy provider (at most one). Without one this
  // is a single-tenant server, and code outside any tenant works as `default`.
  const providers = modules.filter((m) => m.def.tenancy);
  if (providers.length > 1) {
    throw new Error(`more than one module provides tenancy: ${providers.map((m) => m.def.name).join(", ")}`);
  }
  const provider = providers[0]?.def.tenancy;
  // One outside issuer serves every tenant and its tokens name none, so with
  // provisioning on (link-verified-email creates too, where it finds nobody to
  // link), anyone it grants a scope would be let into every tenant with it.
  if (provider && config.provisioning && config.provisioning.mode !== "off") {
    throw new Error(
      `OIDC_PROVISIONING=${config.provisioning.mode} is refused with a tenancy module: it would admit every tenant's people to ` +
        "every other tenant. Use off and register each principal in its tenant (docs/operations/tenancy.md)",
    );
  }
  if (config.demoVisitors && !provider) {
    throw new Error(
      "DEMO_VISITOR_URL needs a tenancy module: each visitor's demo is a company at an address of its own " +
        "(docs/operations/demo-company.md)",
    );
  }
  setFallbackTenant(provider ? undefined : DEFAULT_TENANT_ID);
  // Fleet tunables: the instance's values, which a tenant may override.
  setInstanceTunablesFrom(config);
  const { db, pool } = createDb(config.databaseUrl);
  surviveDrops(pool, (err) => console.warn(`a database connection dropped: ${err.message}`));
  const tenancy = provider ? moduleTenancy(db, provider) : singleTenant;
  let wake = () => {};
  const host = createModuleHost({
    db,
    modules,
    secretKey: config.modules.secretKey,
    wake: () => wake(),
  });
  // The core's migrations, then each module's in its own schema.
  await runMigrations(pool, migrationsOf(modules));
  if (await rowSecurityBypassed(db)) {
    if (provider) throw new Error(BYPASS_REFUSAL);
    console.warn(BYPASS_WARNING);
  }
  await ensureInstallId(db);
  // The identity provider's boot work is the default tenant's until it is
  // per tenant (ADR 0002 phase 2, third part).
  const asDefault = <T>(fn: () => Promise<T>) => runInTenant(DEFAULT_TENANT_ID, fn);
  // A read only. The subject itself is never logged.
  if (await asDefault(() => bootstrapIgnored(db, config.provisioning))) {
    console.log("OIDC_BOOTSTRAP_SUBJECT is ignored: a user or service principal already exists");
  }
  const builtin = await asDefault(() => loadBuiltinAccounts(db, config));
  // Proxy trust and RATE_LIMIT, said once, for the sign-in limiter and the
  // per-network limits alike.
  for (const line of limitWarnings(config)) {
    if (line.level === "warn") console.warn(line.message);
    else console.log(line.message);
  }
  const eventBus = await createEventBus(db, pool, liveEventReader({ db, builtin }));
  // A state row for every loaded module; event delivery queued for those on.
  await host.prepare();
  if (modules.length) {
    console.log(`modules loaded: ${modules.map((m) => `${m.def.name} ${m.def.version}`).join(", ")}`);
  }
  // Positions older than POSITION_RETENTION_DAYS go at once and daily after.
  if (config.positions.retentionDays > 0) await queuePrune(db);
  // Document access log rows older than DOCUMENT_ACCESS_LOG_RETENTION_DAYS, likewise.
  if (config.documents.accessLogRetentionDays > 0) await queueAccessPrune(db);
  // Daily: the lists of apps kept with company sign-ins that ran out.
  await queueAppsPrune(db);
  // Hourly, and daily: compliance notices and the notifications prune.
  await queueComplianceScan(db);
  await queueNotificationsPrune(db);
  // Daily: the email log's prune (EMAIL_LOG_RETENTION_DAYS).
  await queueEmailPrune(db);
  // Daily: v2 exports sent to be imported and left lying (src/v2import/).
  await queueUploadPrune(db);
  // Daily: how much of the files and the database is each company's.
  await queueMeasureAtBoot(db);
  // Hourly: warns the owners of a company that is to be deleted.
  await queueDeletionNotices(db);
  // Every minute: broker tracking updates (the journal, webhooks, email).
  await queueTrackingTick(db);
  // Every minute: money records that changed are posted to the ledger.
  await queueAccountingTick(db);
  // Visitors' demos, only where there are companies at all: the ended ones are
  // cleared away even once DEMO_VISITOR_URL is taken out.
  if (provider) await queueDemoSweep(db);
  if (config.demoVisitors) {
    await queueDemoDrive(db);
    await queueDemoSpares(db);
  }
  // Every minute, with routing: miles still to ask for.
  if (config.routing) {
    console.log(
      config.routing.provider === "highways"
        ? "routing: by the built-in highway map; stops' coordinates are sent nowhere"
        : `routing: coordinates of stops, and roughly of where a first trip sets off, are sent to ${config.routing.provider} at ${new URL(config.routing.url).host}`,
    );
    await queueRouteTick(db);
  }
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
  const forgetting = provider
    ? setInterval(() => {
        forgetGoneTenants(db).catch((err) => console.warn(`gone companies not forgotten: ${err.message}`));
      }, FORGET_EVERY_MS)
    : undefined;
  forgetting?.unref();
  const meter = startMeter(db);
  const stopping = new AbortController();
  // One listener for each open stream.
  setMaxListeners(0, stopping.signal);
  const app = buildApp({
    db,
    stopping: stopping.signal,
    ...(builtin ? { builtin } : {}),
    config,
    version,
    eventBus,
    notificationBus: eventBus.notifications,
    driverProfileIdFor: (principalId) => driverProfileIdFor(db, principalId),
    jobs,
    modules: host,
    tenancy,
    // RATE_LIMIT_STORE=postgres: buckets shared by every instance.
    ...(config.rateLimitStore === "postgres" ? { limiter: new PostgresRateLimiter(db) } : {}),
  });
  return {
    app,
    db,
    pool,
    tenancy,
    // The first steps of a stop (src/shutdown.ts): no new job is taken, and live
    // streams end, so their clients come back to another instance. Requests are
    // still answered.
    windDown: () => void jobs.stop(),
    endStreams: () => stopping.abort(),
    stop: async () => {
      stopping.abort();
      clearInterval(forgetting);
      unwatch();
      // Beside the jobs: one that is slow to end may take all the time there is.
      await Promise.all([jobs.stop(), meter.flush()]);
      await eventBus.stop();
      // Else the pool waits for them, however long they take.
      endDownloads();
      await meter.stop();
      await pool.end();
    },
  };
}
