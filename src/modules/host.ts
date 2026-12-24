import { and, asc, eq, gt, inArray, lte, or, sql } from "drizzle-orm";
import type pg from "pg";
import type { Db, Tx } from "../db/client.js";
import { tenantLockPart } from "../db/locks.js";
import { events, job } from "../db/schema/index.js";
import { type EventRow, writeEvent } from "../events/journal.js";
import type { RowBus } from "../events/sse.js";
import { enqueue } from "../jobs/queue.js";
import { HeldJobError, type JobHandler, RetryableJobError } from "../jobs/runner.js";
import type {
  EnqueueOptions,
  ModuleContext,
  ModuleDb,
  ModuleEvent,
  ModuleNotification,
  ModuleTx,
  NewModuleEvent,
  SettingValues,
} from "../module-api/index.js";
import type { NotificationTypeName } from "../notifications/catalog.js";
import { raiseNotification } from "../notifications/raise.js";
import { currentTenantId, inDefaultTenant, requireTenantId, runInTenant } from "../tenancy/context.js";
import { forEachTenant } from "../tenancy/store.js";
import { registerModuleCatalogs } from "./catalogs.js";
import { type LoadedModule, ModuleError, needsSecretKey, subscribes } from "./manifest.js";
import { type SecretBox, secretBox } from "./secrets.js";
import { withDefaults } from "./settings.js";
import {
  advanceCursor,
  ensureStates,
  findState,
  type ModuleStateRow,
  markConnectionFailed,
  setDeliveryError,
} from "./state.js";

// The module host (docs/adr/0002-modules-and-tenancy.md, phase 1): the loaded
// modules, what the server hands their code (ModuleContext), their jobs, and
// the delivery of journal events to the modules that subscribe.

export const EVENTS_JOB = "module.events";
const EVENTS_BATCH = 100;
// A delivery with nothing to do looks again after this, or sooner when an
// event it wants is written on any instance (nudge).
const EVENTS_IDLE_MS = 60_000;
// A job of a disabled module waits this long before it is looked at again.
const HOLD_MS = 10 * 60_000;
const DEFAULT_ATTEMPTS = 5;
const DEFAULT_BACKOFF = { baseMs: 10_000, capMs: 3_600_000 };

export type ModuleHost = {
  readonly modules: readonly LoadedModule[];
  find(name: string): LoadedModule | undefined;
  // Null when no MODULES_SECRET_KEY is set; then no loaded module needs one.
  readonly box: SecretBox | null;
  contextFor(m: LoadedModule): ModuleContext;
  // The module's settings as its code sees them: defaults filled in, secrets
  // decrypted.
  settingsOf(m: LoadedModule, row: ModuleStateRow): SettingValues;
  credentialsOf(m: LoadedModule, row: ModuleStateRow): Record<string, unknown> | null;
  jobHandlers(): JobHandler[];
  // Queues event delivery for a module, in the caller's transaction.
  queueDelivery(tx: Tx | Db, name: string, runAfter?: Date): Promise<void>;
  // At boot: a state row for every module, and delivery queued for those
  // enabled.
  prepare(): Promise<void>;
  // State rows for the current tenant's loaded modules, made when missing.
  ensureTenant(): Promise<void>;
  // Wakes a module's delivery when an event it wants is written.
  watch(bus: RowBus<EventRow>): () => void;
};

// The modules the current tenant has a say in. One that provides tenancy serves
// the whole server, so only the operator's own tenant, the default one, is told
// of it; to every other company it is no more than a module that isn't loaded.
export const modulesHere = (host: ModuleHost | undefined): readonly LoadedModule[] =>
  (host?.modules ?? []).filter((m) => !m.def.tenancy || inDefaultTenant());

const deliveryKey = (name: string) => `${EVENTS_JOB}:${name}`;

const retryable = (err: unknown): err is Error & { retryAfterMs?: number } =>
  err instanceof Error && (err as { retryable?: unknown }).retryable === true;

// A module's error, as a job error: RetryLater (by its retryable flag) is
// worth another try.
function asJobError(err: unknown): unknown {
  if (!retryable(err)) return err;
  const after = typeof err.retryAfterMs === "number" ? err.retryAfterMs : undefined;
  return new RetryableJobError(err.message, after);
}

// What a module's own event handler threw, apart from the core's errors around it.
class ModuleHandlerError extends Error {
  constructor(public readonly thrown: unknown) {
    super("a module's event handler failed");
  }
}

export function toModuleEvent(e: EventRow): ModuleEvent {
  return {
    id: String(e.id),
    type: e.type,
    occurredAt: e.occurredAt.toISOString(),
    entityKind: e.entityKind,
    entityId: e.entityId,
    secondaryKind: e.secondaryKind,
    secondaryId: e.secondaryId,
    actorKind: e.actorKind,
    actorId: e.actorId,
    severity: e.severity,
    payload: e.payload as Record<string, unknown>,
  };
}

// The journal rows a module's patterns match, as SQL. Event names are lowercase
// words, so a prefix is compared with left(), never LIKE (whose _ matches anything).
function matching(patterns: readonly string[]) {
  if (patterns.includes("*")) return sql`true`;
  const exact = patterns.filter((p) => !p.endsWith(".*"));
  const prefixes = patterns.filter((p) => p.endsWith(".*")).map((p) => p.slice(0, -1));
  return or(
    exact.length ? inArray(events.type, exact) : sql`false`,
    ...prefixes.map((p) => sql`left(${events.type}, ${p.length}) = ${p}`),
  );
}

// An event a module writes: about one of its own kinds of record, with a type
// under its own name. The actor is the system: the module acts on its own.
function writeModuleEvent(m: LoadedModule, tx: Tx, e: NewModuleEvent): void {
  const name = m.def.name;
  if (!Object.hasOwn(m.def.eventKinds ?? {}, e.entityKind)) {
    throw new Error(`module ${name} declares no event kind ${e.entityKind}`);
  }
  if (!MODULE_EVENT_TYPE.test(e.type) || !e.type.startsWith(`${name}.`)) {
    throw new Error(`module ${name}: event type ${e.type} must be ${name}.<...>`);
  }
  if (typeof e.entityId !== "string" || !e.entityId || e.entityId.length > 200) {
    throw new Error(`module ${name}: an event needs an entityId of at most 200 characters`);
  }
  writeEvent(tx, {
    type: e.type,
    entityKind: e.entityKind,
    entityId: e.entityId,
    actor: { kind: "system" },
    ...(e.severity ? { severity: e.severity } : {}),
    ...(e.payload ? { payload: e.payload } : {}),
  });
}

function raiseModuleNotification(m: LoadedModule, tx: Tx, n: ModuleNotification): void {
  const name = m.def.name;
  if (!Object.hasOwn(m.def.notificationTypes ?? {}, n.type)) {
    throw new Error(`module ${name} declares no notification type ${n.type}`);
  }
  if (typeof n.key !== "string" || !n.key) throw new Error(`module ${name}: a notification needs a key`);
  raiseNotification(tx, {
    type: n.type as NotificationTypeName,
    entity: { kind: n.entity.kind, id: n.entity.id },
    data: n.data,
    target: n.to === "holders" ? { kind: "holders" } : { kind: "principal", principalId: n.to.principalId },
    key: `${name}:${n.key}`,
  });
}

const MODULE_EVENT_TYPE = /^[a-z][a-z0-9_]{0,31}(\.[a-z][a-z0-9_]{0,63}){1,4}$/;

export function createModuleHost(opts: {
  db: Db;
  modules: readonly LoadedModule[];
  secretKey: Buffer | null;
  // Tells the job runner to look for work now.
  wake?: () => void;
  log?: Pick<Console, "log" | "warn" | "error">;
}): ModuleHost {
  const { db, modules } = opts;
  const log = opts.log ?? console;
  const byName = new Map(modules.map((m) => [m.def.name, m]));
  for (const m of modules) {
    if (needsSecretKey(m) && !opts.secretKey) {
      throw new ModuleError(
        m.source,
        `${m.def.name} has secret settings or a connect flow, so MODULES_SECRET_KEY must be set`,
      );
    }
  }
  // Already done when loadModules loaded them; again for a caller that
  // checked them itself (the tests). Registering a module twice changes nothing.
  registerModuleCatalogs(modules);
  const box = opts.secretKey ? secretBox(opts.secretKey) : null;
  const wake = () => opts.wake?.();

  const settingsOf = (m: LoadedModule, row: ModuleStateRow): SettingValues => {
    const values = withDefaults(m.def.settings ?? {}, row.settings);
    for (const field of m.secretFields) {
      const sealed = row.secrets[field];
      if (sealed !== undefined && box) values[field] = box.open(m.def.name, field, sealed);
    }
    return values;
  };

  const credentialsOf = (m: LoadedModule, row: ModuleStateRow) =>
    row.credentials && box
      ? (JSON.parse(box.open(m.def.name, "credentials", row.credentials)) as Record<string, unknown>)
      : null;

  // Each tenant gets a state row per loaded module (disabled) the first time
  // anything asks for one on this instance: a tenant made after boot needs
  // no restart.
  const ensured = new Set<string>();
  const ensureTenant = async () => {
    const key = currentTenantId() ?? "";
    if (ensured.has(key) || !modules.length) return;
    await ensureStates(
      db,
      modules.map((m) => m.def.name),
    );
    ensured.add(key);
  };

  const stateOf = async (m: LoadedModule) => {
    await ensureTenant();
    const row = await findState(db, m.def.name);
    if (!row) throw new Error(`module ${m.def.name} has no state row`);
    return row;
  };

  const enqueueFor =
    (m: LoadedModule, store: Tx | Db) =>
    async (kind: string, payload: Record<string, unknown> = {}, options: EnqueueOptions = {}) => {
      const declared = m.def.jobs?.find((j) => j.kind === kind);
      if (!declared) throw new Error(`module ${m.def.name} declares no job ${kind}`);
      await enqueue(store, {
        kind: `${m.def.name}.${kind}`,
        payload,
        maxAttempts: declared.maxAttempts ?? DEFAULT_ATTEMPTS,
        ...(options.dedupeKey !== undefined
          ? { dedupeKey: `${m.def.name}.${kind}:${options.dedupeKey}` }
          : {}),
        ...(options.runAfter ? { runAfter: options.runAfter } : {}),
      });
    };

  // A transaction from the core's own database handle, so the module's events
  // and notifications join the journal at commit like the core's. search_path
  // is the module's schema while its own SQL runs, and the server's default
  // whenever core code writes (enqueue now; events and notifications at
  // commit), so a module table never stands in for a core one.
  const transaction = async <T>(m: LoadedModule, fn: (tx: ModuleTx) => Promise<T>): Promise<T> => {
    let queued = false;
    const result = await db.transaction(async (store) => {
      const client = (store as unknown as { session: { client: pg.PoolClient } }).session.client;
      const modulePath = () => client.query(`set local search_path to "${m.schema}", public`);
      const corePath = () => client.query("set local search_path to default");
      await modulePath();
      const enqueueHere = enqueueFor(m, store);
      let closed = false;
      const open = (what: string) => {
        if (closed) throw new Error(`module ${m.def.name}: ${what} after its transaction ended`);
      };
      const tx: ModuleTx = {
        query: async <R>(text: string, params: readonly unknown[] = []) => {
          open("query");
          const r = await client.query(text, [...params]);
          return { rows: r.rows as R[], rowCount: r.rowCount ?? 0 };
        },
        enqueue: async (kind, payload, options) => {
          open("enqueue");
          await corePath();
          try {
            await enqueueHere(kind, payload, options);
          } finally {
            await modulePath();
          }
          queued = true;
        },
        writeEvent: async (e) => {
          open("writeEvent");
          writeModuleEvent(m, store, e);
        },
        notify: async (n) => {
          open("notify");
          raiseModuleNotification(m, store, n);
          queued = true;
        },
      };
      try {
        const out = await fn(tx);
        await corePath();
        return out;
      } finally {
        closed = true;
      }
    });
    if (queued) wake();
    return result;
  };

  const contextFor = (m: LoadedModule): ModuleContext => {
    const name = m.def.name;
    const moduleDb: ModuleDb = {
      query: (text, params) => transaction(m, (tx) => tx.query(text, params)),
      enqueue: (kind, payload, options) => transaction(m, (tx) => tx.enqueue(kind, payload, options)),
      writeEvent: (e) => transaction(m, (tx) => tx.writeEvent(e)),
      notify: (n) => transaction(m, (tx) => tx.notify(n)),
      transaction: (fn) => transaction(m, fn),
    };
    return {
      module: name,
      schema: m.schema,
      db: moduleDb,
      tenant: () => requireTenantId(),
      settings: async () => settingsOf(m, await stateOf(m)),
      credentials: async () => credentialsOf(m, await stateOf(m)),
      connectionFailed: (reason) => markConnectionFailed(db, name, reason),
      log: {
        info: (message) => log.log(`[module ${name}] ${message}`),
        warn: (message) => log.warn(`[module ${name}] ${message}`),
        error: (message) => log.error(`[module ${name}] ${message}`),
      },
    };
  };

  const queueDelivery = async (store: Tx | Db, name: string, runAfter?: Date) => {
    await enqueue(store, {
      kind: EVENTS_JOB,
      payload: { module: name },
      dedupeKey: deliveryKey(name),
      maxAttempts: 25,
      ...(runAfter ? { runAfter } : {}),
    });
  };

  // One pass of a module's delivery: up to a batch of the events it wants past
  // its cursor, each handled then recorded, in id order. Event ids commit in
  // id order (src/events/journal.ts), so a cursor never passes an event that
  // has yet to commit.
  async function deliver(name: string): Promise<void> {
    const m = byName.get(name);
    if (!m?.def.events) return;
    // One pass per module at a time, on any instance: a second job for the
    // same module (queued by enable or boot while one runs) waits its turn, so
    // events are never handled out of order. The lock is held by a
    // transaction that does nothing else, for as long as the pass runs.
    await db.transaction(async (tx) => {
      const [got] = (
        await tx.execute<{ ok: boolean }>(
          sql`select pg_try_advisory_xact_lock(${tenantLockPart(deliveryKey(name))}) as ok`,
        )
      ).rows;
      if (!got?.ok) {
        await queueDelivery(db, name, new Date(Date.now() + 5_000));
        return;
      }
      await deliverPass(m);
    });
  }

  async function deliverPass(m: LoadedModule): Promise<void> {
    const name = m.def.name;
    const subscription = m.def.events;
    if (!subscription) return;
    const row = await findState(db, name);
    if (!row?.enabled) return;
    const cursor = row.eventCursor ?? 0;
    const [head] = await db.select({ id: sql<number>`coalesce(max(${events.id}), 0)::bigint` }).from(events);
    const upTo = Number(head?.id ?? 0);
    const batch = await db
      .select()
      .from(events)
      .where(and(gt(events.id, cursor), lte(events.id, upTo), matching(subscription.types)))
      .orderBy(asc(events.id))
      .limit(EVENTS_BATCH);
    const ctx = contextFor(m);
    for (const e of batch) {
      try {
        await subscription.handle(toModuleEvent(e), ctx);
      } catch (err) {
        throw new ModuleHandlerError(err);
      }
      await advanceCursor(db, name, e.id);
    }
    const full = batch.length === EVENTS_BATCH;
    // Nothing more it wants up to upTo: skip the rest of the journal it read past.
    if (!full) await advanceCursor(db, name, upTo);
    await queueDelivery(db, name, full ? new Date() : new Date(Date.now() + EVENTS_IDLE_MS));
    if (full) wake();
  }

  const eventsHandler: JobHandler = {
    kind: EVENTS_JOB,
    outside: { inDemo: "skip" },
    heldWhenClosed: true,
    lane: "delivery",
    maxAttempts: 25,
    backoff: { baseMs: 5_000, capMs: 3_600_000 },
    async run(payload) {
      try {
        await deliver(String(payload.module));
      } catch (err) {
        if (err instanceof ModuleHandlerError) throw asJobError(err.thrown);
        // The core's own work failed (a dropped database connection): the
        // module did nothing wrong, so its delivery waits instead of stopping.
        log.error(`module ${String(payload.module)}: event delivery failed:`, err);
        throw new RetryableJobError(err instanceof Error ? err.message : String(err));
      }
    },
    // Delivery stops until an administrator enables the module again, which
    // resumes it from the event that failed.
    giveUp: async (payload, error) => {
      await setDeliveryError(db, String(payload.module), error);
    },
  };

  const moduleJobHandlers = (): JobHandler[] =>
    modules.flatMap((m) =>
      (m.def.jobs ?? []).map(
        (j): JobHandler => ({
          kind: `${m.def.name}.${j.kind}`,
          outside: { inDemo: "skip" },
          lane: j.lane,
          heldWhenClosed: true,
          maxAttempts: j.maxAttempts ?? DEFAULT_ATTEMPTS,
          backoff: j.backoff ?? DEFAULT_BACKOFF,
          async run(payload) {
            // The core's own read: failing, it is not the module's job that did.
            const row = await stateOf(m).catch((err: unknown) => {
              log.error(`module ${m.def.name}: could not read its state:`, err);
              throw new RetryableJobError(err instanceof Error ? err.message : String(err));
            });
            if (!row.enabled) throw new HeldJobError(`module ${m.def.name} is disabled`, HOLD_MS);
            try {
              await j.run(payload, contextFor(m));
            } catch (err) {
              throw asJobError(err);
            }
          },
        }),
      ),
    );

  // One nudge in flight per module is enough: it moves the waiting delivery
  // to now, and that delivery reads every event up to its start. Only a
  // delivery that is idle (attempts 0): one waiting to retry after a failure
  // keeps its backoff, and a module's RetryLater its retryAfterMs, however many
  // events arrive meanwhile.
  const nudging = new Set<string>();
  async function nudge(name: string, tenantId: string | undefined) {
    const key = `${tenantId ?? ""}:${name}`;
    if (nudging.has(key)) return;
    nudging.add(key);
    try {
      // As the event's tenant: its delivery job is that tenant's.
      const move = () =>
        db
          .update(job)
          .set({ runAfter: new Date() })
          .where(
            and(
              eq(job.dedupeKey, deliveryKey(name)),
              eq(job.status, "queued"),
              eq(job.attempts, 0),
              sql`${job.runAfter} > now()`,
            ),
          )
          .returning({ id: job.id });
      const moved = tenantId ? await runInTenant(tenantId, move) : await move();
      if (moved.length) wake();
    } catch (err) {
      log.warn(
        `module ${name}: could not wake event delivery (${err instanceof Error ? err.name : "error"})`,
      );
    } finally {
      nudging.delete(key);
    }
  }

  return {
    modules,
    find: (name) => byName.get(name),
    box,
    contextFor,
    settingsOf,
    credentialsOf,
    jobHandlers: () => (modules.length ? [eventsHandler, ...moduleJobHandlers()] : []),
    queueDelivery,
    ensureTenant,
    // Every active tenant's state rows, and event delivery queued for each
    // tenant's enabled modules.
    async prepare() {
      if (!modules.length) return;
      await forEachTenant(db, async () => {
        await ensureTenant();
        for (const m of modules) {
          if (!m.def.events) continue;
          const row = await stateOf(m);
          if (row.enabled && row.deliveryError === null) await queueDelivery(db, m.def.name);
        }
      });
    },
    watch(bus) {
      const subscribed = modules.filter((m) => m.def.events);
      if (!subscribed.length) return () => {};
      return bus.subscribe((e, tenantId) => {
        for (const m of subscribed) {
          if (m.def.events && subscribes(m.def.events.types, e.type)) {
            void nudge(m.def.name, tenantId);
          }
        }
      });
    },
  };
}
