import type { Readable } from "node:stream";
import { parseArgs } from "node:util";
import { type Config, loadConfig } from "../config.js";
import type { OwnerGuard } from "../core/auth/builtin.js";
import { createDb, type Db, surviveDrops } from "../db/client.js";
import { type ModuleMigrations, runMigrations } from "../db/migrate.js";
import { DEFAULT_TENANT_SLUG, runInTenant, setFallbackTenant } from "../tenancy/context.js";
import { stateOf } from "../tenancy/state.js";
import { findTenantBySlug, TENANT_SLUG_RE } from "../tenancy/store.js";
import { noteTenant, tenantConfig } from "../tenancy/urls.js";
import { CliError, EXIT, failed, notFound, refused, sanitise, usage } from "./errors.js";
import { schemaState } from "./migrations.js";
import { type CommandResult, presenter, table } from "./output.js";

export type CliIo = {
  env: NodeJS.ProcessEnv;
  stdin: Readable & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
};

export type Options = Record<string, { type: "string" | "boolean"; multiple?: boolean }>;

export type Input = {
  // The value of a string option, or undefined when it was not given.
  string(name: string): string | undefined;
  // Every value of a repeatable option.
  strings(name: string): string[];
  flag(name: string): boolean;
  positionals: string[];
};

export type Execute = (context: { db: Db }) => Promise<CommandResult>;

export type Command = {
  // The words that select it, for example "user role set".
  name: string;
  // What follows the name in help.
  synopsis: string;
  summary: string;
  options?: Options;
  // The fewest and most positional arguments.
  args?: [number, number];
  // Checks the arguments, with no database. What it returns runs the command.
  // owners is the built-in identity provider's owner protection, in built-in
  // mode only.
  prepare(input: Input, context: CommandContext): Execute;
  // Manages the built-in accounts, so it is refused when an external issuer is
  // trusted (OIDC_ISSUER set): accounts live at that identity provider.
  builtinOnly?: boolean;
};

export type CommandContext = { config: Config; io: CliIo; owners?: OwnerGuard };

export type CommandModule = { commands: readonly Command[] };

const GLOBAL_OPTIONS = {
  json: { type: "boolean" },
  migrate: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  tenant: { type: "string" },
} as const;
const GLOBAL_FLAGS = new Set(["--json", "--migrate", "--help", "-h"]);
// Global options that take a value, as the next argument or after "=".
const GLOBAL_VALUED = new Set(["--tenant"]);

// The leading words, skipping global flags, with the argument index of each.
function leadingWords(argv: string[]) {
  const words: Array<{ word: string; at: number }> = [];
  let skip = false;
  for (const [at, token] of argv.entries()) {
    if (skip) {
      skip = false;
      continue;
    }
    if (GLOBAL_FLAGS.has(token)) continue;
    if (GLOBAL_VALUED.has(token)) {
      skip = true;
      continue;
    }
    if ([...GLOBAL_VALUED].some((o) => token.startsWith(`${o}=`))) continue;
    if (token.startsWith("-")) break;
    words.push({ word: token, at });
  }
  return words;
}

function select(argv: string[], commands: readonly Command[]) {
  const words = leadingWords(argv);
  const startsWith = (long: string[], short: string[]) => short.every((word, i) => long[i] === word);
  const typed = words.map((w) => w.word);
  const command = commands.find((c) => startsWith(typed, c.name.split(" ")));
  if (command) {
    const used = new Set(words.slice(0, command.name.split(" ").length).map((w) => w.at));
    return { command, rest: argv.filter((_, at) => !used.has(at)), group: [command] };
  }
  // A partial name, such as "user role", names every command under it.
  const group = commands.filter((c) => startsWith(c.name.split(" "), typed));
  return { command: undefined, rest: argv, group };
}

const synopsis = (c: Command) => `olliefms ${c.name}${c.synopsis ? ` ${c.synopsis}` : ""}`;

const UNAVAILABLE = "(unavailable: OIDC_ISSUER is set, so accounts are managed at the identity provider)";

// Help reads the mode from the environment alone, so it works without a valid
// configuration.
export const externalMode = (env: NodeJS.ProcessEnv) => !!env.OIDC_ISSUER;

function helpText(commands: readonly Command[], external: boolean): string {
  const [only] = commands;
  const summary = (c: Command) => (external && c.builtinOnly ? `${c.summary} ${UNAVAILABLE}` : c.summary);
  const body =
    commands.length === 1 && only
      ? [`Usage: ${synopsis(only)}`, "", summary(only)]
      : [
          "Usage: olliefms <command> [options]",
          "",
          "Commands:",
          ...commands.flatMap((c) => [`  ${synopsis(c)}`, `      ${summary(c)}`]),
        ];
  return [
    ...body,
    "",
    "<user> is a username or a user id. Passwords come from --password-file F",
    "(- reads stdin) or a terminal prompt, never from an argument.",
    "",
    "Options for every command:",
    ...table([
      ["  --json", "machine-readable output, errors included"],
      ["  --migrate", "apply pending database migrations first"],
      ["  --tenant SLUG", "the tenant to work in (or OLLIE_TENANT); default: default"],
      ["  -h, --help", "show help"],
    ]),
    "",
    "Exit codes: 0 ok, 1 error, 2 usage, 3 not found, 4 refused,",
    "5 migrations pending, or a database newer than this build.",
  ].join("\n");
}

function parse(command: Command, args: string[]): Input {
  const options: Options = { ...command.options };
  let parsed: { values: Record<string, unknown>; positionals: string[] };
  try {
    parsed = parseArgs({
      args,
      options: { ...options, ...GLOBAL_OPTIONS },
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    // parseArgs quotes what was typed, which may be a secret. Say it ourselves.
    if ((err as { code?: string }).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      throw usage("unknown option, or one this command does not take");
    }
    throw usage("an option is missing its value, or a flag was given one");
  }
  const [min, max] = command.args ?? [0, 0];
  if (parsed.positionals.length < min) throw usage("missing argument");
  if (parsed.positionals.length > max) {
    const roles = command.options?.role ? "; repeat --role or --scope for each value" : "";
    throw usage(`too many arguments${roles}`);
  }
  const values = parsed.values;
  return {
    string: (name) => (typeof values[name] === "string" ? (values[name] as string) : undefined),
    strings: (name) => (Array.isArray(values[name]) ? (values[name] as string[]) : []),
    flag: (name) => values[name] === true,
    positionals: parsed.positionals,
  };
}

async function tenantFor(db: Db, slug: string | undefined) {
  const want = slug ?? DEFAULT_TENANT_SLUG;
  if (!TENANT_SLUG_RE.test(want)) throw usage("--tenant must be a tenant's slug");
  const found = await findTenantBySlug(db, want);
  if (!found) throw notFound("no_such_tenant", "no such tenant");
  // Nothing may be put into a company that was deleted.
  if (stateOf(found) === "deleted") throw refused("tenant-deleted", "the tenant was deleted");
  return found;
}

function config(env: NodeJS.ProcessEnv): Config {
  try {
    return loadConfig(env);
  } catch (err) {
    // loadConfig names the setting and the rule, never the value.
    throw failed(err instanceof Error ? err.message : "invalid configuration");
  }
}

async function ensureSchema(
  pool: Parameters<typeof schemaState>[0],
  migrate: boolean,
  modules: readonly ModuleMigrations[],
) {
  const state = await schemaState(pool, modules);
  if (state === "ahead") {
    throw new CliError(
      "migrations",
      "the database has migrations newer than this build; run the olliefms version that matches it",
    );
  }
  if (state === "current") return;
  if (!migrate) {
    throw new CliError("migrations", "database migrations are pending; run again with --migrate");
  }
  await runMigrations(pool, modules);
}

// Runs one command and returns its exit code. It starts no listener, seeds
// nothing, and closes its own pool. Nothing is thrown to the caller.
export async function runCli(
  argv: string[],
  io: CliIo,
  modules: readonly CommandModule[],
  owners?: OwnerGuard,
  // The loaded modules' migrations, checked (and with --migrate applied) after the core's.
  moduleMigrations: readonly ModuleMigrations[] = [],
): Promise<number> {
  const commands = modules.flatMap((m) => m.commands);
  const out = presenter(io, argv.includes("--json"));
  let close = async () => {};
  let selected: readonly Command[] = commands;
  try {
    if (argv.some((a) => a === "--password" || a.startsWith("--password="))) {
      throw usage(
        "--password is not accepted: arguments are visible to other processes and kept in shell " +
          "history; use --password-file F (- reads stdin)",
      );
    }
    const { command, rest, group } = select(argv, commands);
    if (group.length) selected = group;
    if (argv.includes("--help") || argv.includes("-h")) {
      if (!group.length) throw usage("unknown command");
      out.help(helpText(group, externalMode(io.env)));
      return 0;
    }
    if (!command) throw usage(argv.length ? "unknown command" : "no command given");
    // Before the arguments are checked: no form of the command is available.
    if (command.builtinOnly && externalMode(io.env)) {
      const { oidc } = config(io.env);
      if (oidc) {
        throw refused(
          "managed_by_idp",
          `managed_by_idp: this instance trusts ${oidc.issuer}; manage accounts there`,
        );
      }
    }
    const input = parse(command, rest);
    // As the tenant the command works in sees it (src/tenancy/urls.ts).
    const settings = tenantConfig(config(io.env));
    const execute = command.prepare(input, { config: settings, io, ...(owners ? { owners } : {}) });

    const { db, pool } = createDb(settings.databaseUrl, { max: 2, connectionTimeoutMillis: 10_000 });
    // Said by the query that fails, never by the raw error.
    surviveDrops(pool);
    close = () => pool.end();
    await ensureSchema(pool, input.flag("migrate"), moduleMigrations);
    // Every command works in one tenant, as that tenant: row-level security
    // shows it that tenant's rows only (docs/operations/tenancy.md).
    const tenant = await tenantFor(db, input.string("tenant") ?? io.env.OLLIE_TENANT);
    setFallbackTenant(tenant.id);
    noteTenant(tenant);
    const result = await runInTenant(tenant.id, () => execute({ db }));
    out.result(result);
    return result.refused ? EXIT.refused : 0;
  } catch (err) {
    const error = sanitise(err);
    out.failure(error, error.code === "usage" ? helpText(selected, externalMode(io.env)) : undefined);
    return EXIT[error.code];
  } finally {
    await close().catch(() => {});
  }
}
