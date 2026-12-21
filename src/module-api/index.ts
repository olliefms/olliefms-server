// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 OG Holdings US, Inc.
//
// @olliefms/module-api: everything an OllieFMS module may rely on. This
// directory is the designated Module Interface (docs/legal/MODULE-INTERFACE.md)
// and is also licensed under the Apache License, version 2.0, so a module may
// compile against it under any licence. It imports nothing from the server and
// nothing from npm: the server implements it, a module consumes it.
//
// A module is an npm package whose default export (or `module` export) is the
// value defineModule returns. The server loads the packages named in
// OLLIE_MODULES at boot (docs/operations/modules.md). A module never adds an
// HTTP route: the core owns the API (docs/adr/0002-modules-and-tenancy.md).

// The version of this interface. A module names the versions it supports in
// `coreApi`; until 1.0.0 a minor version may break modules written for an
// earlier one.
export const MODULE_API_VERSION = "0.3.0";

// --- Settings -------------------------------------------------------------

type FieldBase = {
  // Shown to administrators beside the field.
  description?: string;
  // Refused when missing (a secret field: when not set).
  required?: boolean;
  // Write-only: stored encrypted (MODULES_SECRET_KEY), never returned to any
  // client, handed only to the module's own code.
  secret?: boolean;
};

export type StringField = FieldBase & {
  type: "string";
  default?: string;
  minLength?: number;
  maxLength?: number;
  // A JavaScript regular expression, without flags, the whole value must match.
  pattern?: string;
};
export type IntegerField = FieldBase & {
  type: "integer";
  default?: number;
  minimum?: number;
  maximum?: number;
};
export type BooleanField = FieldBase & { type: "boolean"; default?: boolean };
export type EnumField = FieldBase & { type: "enum"; values: readonly string[]; default?: string };

export type SettingField = StringField | IntegerField | BooleanField | EnumField;

// Builders, so a module writes `setting.string({ required: true })`.
export const setting = {
  string: (f: Omit<StringField, "type"> = {}): StringField => ({ ...f, type: "string" }),
  integer: (f: Omit<IntegerField, "type"> = {}): IntegerField => ({ ...f, type: "integer" }),
  boolean: (f: Omit<BooleanField, "type"> = {}): BooleanField => ({ ...f, type: "boolean" }),
  enum: (values: readonly string[], f: Omit<EnumField, "type" | "values"> = {}): EnumField => ({
    ...f,
    type: "enum",
    values,
  }),
};

export type SettingValue = string | number | boolean;
export type SettingValues = Record<string, SettingValue>;

// --- What the server hands a module --------------------------------------

// A query against the server's Postgres database, with search_path set to the
// module's own schema (mod_<name>) and then public. By contract a module writes
// only its own schema: core records change only through the core.
export type QueryResult<R> = { rows: R[]; rowCount: number };

export type ModuleTx = {
  query<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<QueryResult<R>>;
  // Queues one of this module's jobs, committed with the transaction.
  enqueue(kind: string, payload?: Record<string, unknown>, options?: EnqueueOptions): Promise<void>;
  // Writes an event to the server's journal, committed with the transaction.
  // Its entityKind is one the module declares in eventKinds, and its type
  // starts with the module's name: `<module>.<...>`.
  writeEvent(event: NewModuleEvent): Promise<void>;
  // Raises one of the module's notification types, committed with the
  // transaction. Call it after the writeEvent that caused it.
  notify(notification: ModuleNotification): Promise<void>;
};

export type NewModuleEvent = {
  type: string;
  entityKind: string;
  entityId: string;
  severity?: "info" | "warning" | "error";
  // Small: ids, numbers and names, never a whole record or a secret.
  payload?: Record<string, unknown>;
};

export type ModuleNotification = {
  // One of the module's notificationTypes.
  type: string;
  // What it is about; the push message's path gets it.
  entity: { kind: string; id: string };
  // What every recipient sees: small, never a secret.
  data: Record<string, unknown>;
  // Makes it one notification per recipient: raising the same key again
  // reaches no one twice. Scoped to the module.
  key: string;
  // holders: everyone holding one of the type's scopes. Or one principal (a
  // user or service account id the module was given by the core), if they
  // hold one of them.
  to: "holders" | { principalId: string };
};

export type ModuleDb = ModuleTx & {
  // Runs fn in one transaction (read committed); a throw rolls it back.
  transaction<T>(fn: (tx: ModuleTx) => Promise<T>): Promise<T>;
};

export type EnqueueOptions = {
  // At most one waiting job per key; queueing again moves it to now (or
  // runAfter) and takes the new payload. Scoped to the module.
  dedupeKey?: string;
  runAfter?: Date;
};

export type ModuleLog = {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
};

export type ModuleContext = {
  // The module's name.
  readonly module: string;
  // Its Postgres schema: mod_<name>.
  readonly schema: string;
  // Its queries run as the tenant whose work this is (the request's, the
  // job's or the event's): row-level security shows them that tenant's rows
  // only, the module's own tables included (docs/operations/modules.md).
  readonly db: ModuleDb;
  // The id of that tenant. Each tenant enables, configures and connects the
  // module on its own.
  tenant(): string;
  // The module's settings as stored, secret fields included, defaults filled in.
  settings(): Promise<SettingValues>;
  // What the connect flow's finish returned, or null when not connected.
  credentials(): Promise<Record<string, unknown> | null>;
  // Records that the connection no longer works (for example the outside
  // system refused the credentials); administrators see the reason.
  connectionFailed(reason: string): Promise<void>;
  log: ModuleLog;
};

// One row of the server's event journal, as a module receives it. Payloads are
// the core's own and may gain fields; never rely on a field the event's
// documentation (docs/STATE_MACHINES.md) does not name. They are whole: fields
// the API masks from some readers (pay rates, compliance details) are not
// masked here, so a module that sends them elsewhere must say so in its
// documentation.
export type ModuleEvent = {
  // The journal's id: increasing, delivered in this order.
  id: string;
  type: string;
  occurredAt: string;
  entityKind: string;
  entityId: string;
  secondaryKind: string | null;
  secondaryId: string | null;
  actorKind: string;
  actorId: string | null;
  severity: string;
  payload: Record<string, unknown>;
};

// Thrown by a job or an event handler for a failure worth trying again later
// (a service that was down or busy). Anything else gives up at once. The
// server recognises it by `retryable`, so a module's own copy of this package
// works too.
export class RetryLater extends Error {
  readonly retryable = true;
  constructor(
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "RetryLater";
  }
}

// --- What a module declares ----------------------------------------------

// A scope the module adds, keyed by its name: `<module>.<resource>:<action>`,
// ending in `:self` when it reaches only the holder's own records. Routes are
// the core's, so a module's scope guards what its own data reaches: the
// event kinds and notification types it declares, and whatever a future
// backend interface lets it check.
export type ScopeDeclaration = {
  // One sentence an administrator reads when granting it.
  description: string;
  // Names of the built-in roles of the server's own identity provider that
  // hold it (docs/operations/modules.md lists them); its owner role holds every
  // module scope anyway. A name the server does not know grants nothing. With
  // an outside identity provider, that provider's administrator grants it.
  defaultRoles?: readonly string[];
};

// A kind of record the module writes events about, keyed by its name:
// `<module>.<kind>`. A caller sees those events (on /v1/events and its stream)
// only when it holds readScope: one of the module's own scopes or a core one.
export type EventKindDeclaration = { readScope: string };

// A notification type the module raises, keyed by its name: `<module>.<type>`.
export type NotificationTypeDeclaration = {
  // A recipient needs one of these: the module's own scopes or core ones.
  scopes: readonly string[];
  // Sent by webhook too (default true), or in-app and push only.
  webhook?: boolean;
  // How a push service treats it (default normal).
  urgency?: "high" | "normal";
  title(data: Record<string, unknown>): string;
  body(data: Record<string, unknown>): string;
  // A path in the app to open, for push.
  path(entity: { kind: string; id: string }, data: Record<string, unknown>): string;
};

export type ModuleJob = {
  // Short name; the job's kind is `<module>.<kind>`.
  kind: string;
  // default: one at a time on each instance, shared with the core's own
  // default jobs. delivery: several at once, for calls to outside systems.
  lane: "default" | "delivery";
  // Tries before giving up (default 5).
  maxAttempts?: number;
  // Wait before a retry: base doubled each time, up to cap (default 10 s, 1 h).
  backoff?: { baseMs: number; capMs: number };
  // May run more than once (a lapsed claim is taken again), so it must be safe
  // to repeat.
  run(payload: Record<string, unknown>, ctx: ModuleContext): Promise<void>;
};

export type EventSubscription = {
  // Event types, exact ("trip.dispatched") or a prefix ending in ".*" ("trip.*").
  types: readonly string[];
  // Called once per event, at least once, in journal order. A throw holds this
  // module's later events until it succeeds (RetryLater) or gives up.
  handle(event: ModuleEvent, ctx: ModuleContext): Promise<void>;
};

export type ConnectFlow = {
  // Where to send the administrator's browser: the outside system's authorize
  // URL, carrying `state` and `redirectUri` unchanged.
  start(input: { redirectUri: string; state: string; settings: SettingValues }): Promise<{ url: string }>;
  // Called with the query the outside system sent back to redirectUri (state
  // already checked). Returns what the module's code will need later, stored
  // encrypted, and a label naming the connected account for administrators.
  finish(input: {
    redirectUri: string;
    query: Record<string, string>;
    settings: SettingValues;
  }): Promise<{ credentials: Record<string, unknown>; account?: string }>;
  // Optional: revoke at the outside system when an administrator disconnects.
  // A failure is logged; the credentials are dropped either way.
  disconnect?(input: { credentials: Record<string, unknown>; settings: SettingValues }): Promise<void>;
};

export type CommandResult = { data: Record<string, unknown>; text: string[] };

export type ModuleCommand = {
  // Words after the module's name: `olliefms <module> <name>`.
  name: string;
  synopsis?: string;
  summary: string;
  // The fewest and most positional arguments (default none).
  args?: [number, number];
  options?: Record<string, { type: "string" | "boolean"; multiple?: boolean }>;
  // Every run is recorded in the admin audit log with the module and command.
  run(
    input: {
      positionals: string[];
      string(name: string): string | undefined;
      strings(name: string): string[];
      flag(name: string): boolean;
    },
    ctx: ModuleContext,
  ): Promise<CommandResult>;
};

// --- Tenancy --------------------------------------------------------------

// A tenant as a tenancy provider sees it.
export type TenantInfo = {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: "active" | "suspended";
  // The tenant's own public URL, or null for PUBLIC_BASE_URL.
  readonly baseUrl: string | null;
};

export type TenantRequest = {
  // The request's host, as the client sent it (no port): Host, or the
  // forwarded host when the server trusts the proxy that set it.
  readonly host: string;
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
};

// What a request is for: a tenant, nothing (answered 404 with no body, which
// reveals nothing), or another address (answered 302).
export type TenantResolution = { tenant: string } | { notFound: true } | { redirect: string };

export type TenantDirectory = {
  bySlug(slug: string): Promise<TenantInfo | undefined>;
  // The tenant whose base URL has this host.
  byHost(host: string): Promise<TenantInfo | undefined>;
};

// Decides which tenant each request is for, before anything else reads it.
// Without one the server serves its one tenant, `default`, whatever the host.
// At most one loaded module may provide it, and a server with one refuses to
// boot when its database role bypasses row-level security.
export type TenancyProvider = {
  resolve(request: TenantRequest, tenants: TenantDirectory): Promise<TenantResolution>;
};

// --- Factoring backend -----------------------------------------------------

// A file the core hands a factoring backend: the schedule, an invoice, or a
// document page that goes with the invoice.
export type FactoringFile = {
  readonly filename: string;
  readonly contentType: string;
  readonly content: Uint8Array;
};

// A schedule of accounts, submitted through a module (since 0.3.0). The
// invoices' files are the ones the fleet's customer requires (its packaging:
// one combined PDF, or each file apart).
export type FactoringSubmission = {
  // The same on every try of one submission; new when the fleet submits the
  // schedule again after a failure.
  readonly submissionId: string;
  readonly factor: { readonly id: string; readonly name: string };
  readonly schedule: {
    readonly id: string;
    readonly number: number;
    readonly total: number;
    readonly pdf: FactoringFile;
  };
  readonly invoices: ReadonlyArray<{
    readonly id: string;
    readonly invoiceNumber: string;
    readonly invoicedOn: string;
    readonly dueOn: string;
    readonly amount: number;
    readonly debtor: { readonly name: string; readonly mcNumber: string | null };
    readonly loadNumbers: readonly string[];
    readonly files: readonly FactoringFile[];
  }>;
};

// One movement a factor reported. `reference` is the factor's own id for it:
// the core records each reference once per factor, however often it is
// reported. Funding is not reported here: the fleet records a purchase against
// its deposit (POST /v1/factoring/schedules/{id}/fund).
export type FactorReportEntry = {
  readonly reference: string;
  readonly kind: "reserve_release" | "chargeback" | "chargeback_fee" | "repurchase" | "other_fee";
  // Positive, in dollars, to the cent.
  readonly amount: number;
  // YYYY-MM-DD.
  readonly on: string;
  // The invoice it is about, by the fleet's invoice number, if any.
  readonly invoiceNumber?: string;
  readonly note?: string;
};

// Connects a factoring company's own system (since 0.3.0). A factor names the
// module that serves it (its `module`); the core calls these from its own jobs,
// outside any transaction, as the factor's tenant. Throw RetryLater (an error
// with retryable: true) when the factor's system is down or busy.
export type FactoringBackend = {
  // Hands the schedule to the factor. The reference (the factor's batch or
  // schedule id) is recorded with the submission. It may be called more than
  // once for the same submission (a retry after a crash or a lost answer): it
  // must be idempotent on `submissionId`, answering the factor's existing
  // reference rather than submitting twice. A schedule submitted again after
  // a failure comes with a new submissionId.
  submit(submission: FactoringSubmission, ctx: ModuleContext): Promise<{ reference: string | null }>;
  // The movements the factor reported on or after `since` (YYYY-MM-DD; null:
  // all it has). Called once a day for each factor the module serves.
  report?(
    query: { readonly factor: { readonly id: string; readonly name: string }; readonly since: string | null },
    ctx: ModuleContext,
  ): Promise<readonly FactorReportEntry[]>;
};

export type ModuleDefinition = {
  // Lowercase letters, digits and underscores, starting with a letter, at most
  // 32 characters. Also the schema name (mod_<name>) and the job kind prefix.
  name: string;
  title: string;
  description?: string;
  publisher: string;
  // The module's own version (semver).
  version: string;
  // An SPDX licence expression.
  license: string;
  // The versions of this interface the module works with: "^0.1.0", "~0.1.2"
  // or an exact version.
  coreApi: string;
  // Absolute path of a folder of SQL migrations in drizzle-kit's format
  // (meta/_journal.json beside the .sql files), for example
  // fileURLToPath(new URL("../migrations", import.meta.url)). They run at boot
  // in schema mod_<name>, after the core's.
  migrations?: string;
  settings?: Record<string, SettingField>;
  connect?: ConnectFlow;
  scopes?: Record<string, ScopeDeclaration>;
  eventKinds?: Record<string, EventKindDeclaration>;
  notificationTypes?: Record<string, NotificationTypeDeclaration>;
  events?: EventSubscription;
  jobs?: readonly ModuleJob[];
  commands?: readonly ModuleCommand[];
  tenancy?: TenancyProvider;
  // Since 0.3.0: submits schedules to, and reads reports from, the factoring
  // companies whose factor record names this module.
  factoring?: FactoringBackend;
};

export type OllieModule = ModuleDefinition & { readonly moduleApi: typeof MODULE_API_VERSION };

// Marks a definition as a module built against this version of the interface.
export function defineModule(definition: ModuleDefinition): OllieModule {
  return { ...definition, moduleApi: MODULE_API_VERSION };
}
