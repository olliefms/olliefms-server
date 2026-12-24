import { z } from "zod";
import { isScope, MODULE_SCOPE_PATTERN } from "../core/auth/scopes.js";
import { MODULE_API_VERSION, type ModuleDefinition, type SettingField } from "../module-api/index.js";
import { MODULE_NOTIFICATION_TYPE_PATTERN } from "../notifications/catalog.js";
import { isRange, parseVersion, satisfies } from "./semver.js";

// A module as the host keeps it: its definition, checked, and where it came from.
export type LoadedModule = {
  // The OLLIE_MODULES entry it was loaded from.
  source: string;
  def: ModuleDefinition;
  // mod_<name>: its Postgres schema.
  schema: string;
  secretFields: readonly string[];
};

export class ModuleError extends Error {
  constructor(source: string, message: string) {
    super(`Module ${source}: ${message}`);
  }
}

export const MODULE_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const JOB_KIND = /^[a-z][a-z0-9_-]{0,63}$/;
const COMMAND_WORD = /^[a-z][a-z0-9-]{0,31}$/;
const ROLE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const EVENT_KIND = /^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$/;
// An event type, a prefix ending in .*, or * for every event.
const EVENT_PATTERN = /^(\*|[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*(\.\*)?)$/;

// Names a module may not take: the core's own words in the CLI, job kinds and
// routes, and schema names Postgres or the host use.
export const RESERVED_NAMES = new Set([
  "demo",
  "email",
  "brand",
  "module",
  "modules",
  "system",
  "core",
  "olliefms",
  "public",
  "drizzle",
  "idp",
  "user",
  "principal",
  "device",
  "oidc",
  "document",
  "webhook",
  "tenant",
  "push",
  "bootstrap",
  "facility",
  "trip",
  "positions",
  "documents",
  "notifications",
  "compliance",
  "ifta",
  "tls",
  "v2",
]);

const fn = z.custom<(...args: never[]) => unknown>((v) => typeof v === "function", "must be a function");
const text = (max: number) => z.string().min(1).max(max);

const base = {
  description: z.string().max(1000).optional(),
  required: z.boolean().optional(),
  secret: z.boolean().optional(),
};
const Field = z.discriminatedUnion("type", [
  z
    .object({
      ...base,
      type: z.literal("string"),
      default: z.string().optional(),
      minLength: z.number().int().min(0).optional(),
      maxLength: z.number().int().min(1).max(100_000).optional(),
      pattern: z
        .string()
        .refine((p) => {
          try {
            new RegExp(p, "u");
            return true;
          } catch {
            return false;
          }
        }, "must be a valid regular expression")
        .optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("integer"),
      default: z.number().int().optional(),
      minimum: z.number().int().optional(),
      maximum: z.number().int().optional(),
    })
    .strict(),
  z.object({ ...base, type: z.literal("boolean"), default: z.boolean().optional() }).strict(),
  z
    .object({
      ...base,
      type: z.literal("enum"),
      values: z.array(text(200)).min(1).max(200),
      default: z.string().optional(),
    })
    .strict(),
]);

const Definition = z
  .object({
    moduleApi: z.string(),
    name: z.string().regex(MODULE_NAME, "must be lowercase letters, digits and _, starting with a letter"),
    title: text(200),
    description: z.string().max(2000).optional(),
    publisher: text(200),
    version: z.string().refine((v) => parseVersion(v) !== null, "must be a version such as 1.2.3"),
    license: text(200),
    coreApi: z.string().refine(isRange, "must be ^x.y.z, ~x.y.z or x.y.z"),
    migrations: z
      .string()
      .refine((p) => p.startsWith("/"), "must be an absolute path")
      .optional(),
    settings: z.record(z.string().regex(FIELD_NAME, "is not a valid setting name"), Field).optional(),
    connect: z.object({ start: fn, finish: fn, disconnect: fn.optional() }).strict().optional(),
    scopes: z
      .record(
        z.string(),
        z
          .object({
            description: text(500),
            defaultRoles: z.array(z.string().regex(ROLE_NAME, "is not a role name")).max(20).optional(),
          })
          .strict(),
      )
      .optional(),
    eventKinds: z.record(z.string(), z.object({ readScope: z.string().min(1) }).strict()).optional(),
    notificationTypes: z
      .record(
        z.string(),
        z
          .object({
            scopes: z.array(z.string().min(1)).min(1).max(10),
            webhook: z.boolean().optional(),
            urgency: z.enum(["high", "normal"]).optional(),
            title: fn,
            body: fn,
            path: fn,
          })
          .strict(),
      )
      .optional(),
    events: z
      .object({
        types: z.array(z.string().regex(EVENT_PATTERN, "is not an event type or prefix")).min(1).max(100),
        handle: fn,
      })
      .strict()
      .optional(),
    jobs: z
      .array(
        z
          .object({
            kind: z.string().regex(JOB_KIND, "is not a valid job kind"),
            lane: z.enum(["default", "delivery"]),
            maxAttempts: z.number().int().min(1).max(1000).optional(),
            backoff: z
              .object({ baseMs: z.number().int().min(1), capMs: z.number().int().min(1) })
              .strict()
              .optional(),
            run: fn,
          })
          .strict(),
      )
      .max(100)
      .optional(),
    commands: z
      .array(
        z
          .object({
            name: z
              .string()
              .refine(
                (n) => n.split(" ").every((w) => COMMAND_WORD.test(w)),
                "must be lowercase words separated by single spaces",
              ),
            synopsis: z.string().max(200).optional(),
            summary: text(500),
            args: z.tuple([z.number().int().min(0), z.number().int().min(0)]).optional(),
            options: z
              .record(
                z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
                z.object({ type: z.enum(["string", "boolean"]), multiple: z.boolean().optional() }).strict(),
              )
              .optional(),
            run: fn,
          })
          .strict(),
      )
      .max(100)
      .optional(),
    // Module interface 0.2.0: the tenancy provider (src/tenancy/provider.ts).
    tenancy: z.object({ resolve: fn }).strict().optional(),
    // Module interface 0.3.0: a factoring backend (src/factoring/backend.ts).
    factoring: z.object({ submit: fn, report: fn.optional() }).strict().optional(),
  })
  .strict();

// A field's default, checked against the field's own rules.
function fieldProblem(name: string, f: SettingField): string | null {
  if (f.secret && f.type !== "string") return `setting ${name}: only a string setting can be secret`;
  if (f.secret && f.default !== undefined) return `setting ${name}: a secret setting has no default`;
  if (f.type === "enum" && f.default !== undefined && !f.values.includes(f.default)) {
    return `setting ${name}: the default is not one of its values`;
  }
  if (f.type === "integer" && f.minimum !== undefined && f.maximum !== undefined && f.minimum > f.maximum) {
    return `setting ${name}: minimum is above maximum`;
  }
  return null;
}

// What a package exported, checked against this server's module interface. The
// module's code is never called here.
export function checkModule(source: string, exported: unknown): LoadedModule {
  const candidate =
    exported && typeof exported === "object"
      ? ((exported as Record<string, unknown>).default ?? (exported as Record<string, unknown>).module)
      : undefined;
  if (!candidate || typeof candidate !== "object") {
    throw new ModuleError(source, "exports no module (a default or `module` export made by defineModule)");
  }
  const parsed = Definition.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")} ` : "";
    throw new ModuleError(source, `invalid definition: ${where}${issue?.message ?? "invalid"}`);
  }
  const def = candidate as ModuleDefinition & { moduleApi: string };
  if (RESERVED_NAMES.has(def.name)) throw new ModuleError(source, `the name ${def.name} is reserved`);
  if (!satisfies(MODULE_API_VERSION, def.coreApi)) {
    throw new ModuleError(
      source,
      `${def.name} needs module API ${def.coreApi}; this server provides ${MODULE_API_VERSION}`,
    );
  }
  const kinds = new Set<string>();
  for (const job of def.jobs ?? []) {
    if (kinds.has(job.kind)) throw new ModuleError(source, `job kind ${job.kind} is declared twice`);
    kinds.add(job.kind);
  }
  const commands = new Set<string>();
  for (const command of def.commands ?? []) {
    if (commands.has(command.name))
      throw new ModuleError(source, `command ${command.name} is declared twice`);
    commands.add(command.name);
    const [min, max] = command.args ?? [0, 0];
    if (min > max) throw new ModuleError(source, `command ${command.name}: args minimum is above maximum`);
  }
  const own = (what: string, name: string) => {
    if (!name.startsWith(`${def.name}.`))
      throw new ModuleError(source, `${what} ${name} must start with ${def.name}.`);
  };
  // A scope it may name: one of its own, or the core's.
  const known = (where: string, scope: string) => {
    if (Object.hasOwn(def.scopes ?? {}, scope)) return;
    if (scope.includes(".") || !isScope(scope))
      throw new ModuleError(source, `${where} names ${scope}, which is neither its own scope nor a core one`);
  };
  // Checked here rather than by the schema, whose error for a bad record key
  // does not say which rule it broke.
  const shaped = (what: string, name: string, pattern: RegExp, form: string) => {
    if (!pattern.test(name)) throw new ModuleError(source, `${what} ${name} is not ${form}`);
    own(what, name);
  };
  for (const name of Object.keys(def.scopes ?? {}))
    shaped("scope", name, MODULE_SCOPE_PATTERN, "a scope name (<module>.<resource>:<action>)");
  for (const [name, kind] of Object.entries(def.eventKinds ?? {})) {
    shaped("event kind", name, EVENT_KIND, "an event kind (<module>.<kind>)");
    known(`event kind ${name}`, kind.readScope);
  }
  for (const [name, type] of Object.entries(def.notificationTypes ?? {})) {
    shaped(
      "notification type",
      name,
      MODULE_NOTIFICATION_TYPE_PATTERN,
      "a notification type (<module>.<type>)",
    );
    for (const scope of type.scopes) known(`notification type ${name}`, scope);
  }
  const secretFields: string[] = [];
  for (const [name, field] of Object.entries(def.settings ?? {})) {
    const problem = fieldProblem(name, field);
    if (problem) throw new ModuleError(source, problem);
    if (field.secret) secretFields.push(name);
  }
  return { source, def, schema: `mod_${def.name}`, secretFields };
}

// Two modules with one name, or a module claiming something another claims,
// fail boot.
export function checkTogether(modules: readonly LoadedModule[]): void {
  const seen = new Map<string, string>();
  for (const m of modules) {
    const other = seen.get(m.def.name);
    if (other) throw new ModuleError(m.source, `the name ${m.def.name} is also taken by ${other}`);
    seen.set(m.def.name, m.source);
  }
}

// Whether a module subscribed to an event type.
export function subscribes(patterns: readonly string[], type: string): boolean {
  return patterns.some(
    (p) => p === "*" || p === type || (p.endsWith(".*") && type.startsWith(p.slice(0, -1))),
  );
}

export const needsSecretKey = (m: LoadedModule) => m.secretFields.length > 0 || m.def.connect !== undefined;

// The migrations of the modules that ship some, in load order.
export const migrationsOf = (modules: readonly LoadedModule[]) =>
  modules.flatMap((m) => (m.def.migrations ? [{ schema: m.schema, folder: m.def.migrations }] : []));
