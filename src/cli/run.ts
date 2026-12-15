import { loadConfig } from "../config.js";
import { coreCommands } from "../core/cli/core.js";
import { moduleCommands } from "../modules/cli.js";
import { loadModules } from "../modules/load.js";
import { type LoadedModule, migrationsOf } from "../modules/manifest.js";
import { unavailableBuiltinCommands } from "./builtinCommands.js";
import { type CliIo, type CommandModule, externalMode, runCli } from "./runner.js";

// The modules OLLIE_MODULES names. A configuration that does not load names
// none: the command then fails on the configuration itself.
function moduleSources(env: NodeJS.ProcessEnv): string[] {
  try {
    return loadConfig(env).modules.sources;
  } catch {
    return [];
  }
}

// The composition root: the commands this build registers. The built-in
// identity provider's commands, and its owner protection, come from src/idp,
// imported here only in built-in mode (OIDC_ISSUER unset). In external mode the
// module is never loaded, and its commands are known by name only, to refuse
// them. A failed import rejects, and the CLI fails. So does a module that
// OLLIE_MODULES names and that does not load.
export async function run(argv: string[], io: CliIo): Promise<number> {
  let modules: LoadedModule[];
  try {
    modules = await loadModules(moduleSources(io.env));
  } catch (err) {
    io.stderr.write(`olliefms: ${err instanceof Error ? err.message : "a module failed to load"}\n`);
    return 1;
  }
  const loaded = moduleCommands(modules);
  const migrations = migrationsOf(modules);
  const withCore = (first: CommandModule): CommandModule[] => [first, coreCommands, loaded];
  if (externalMode(io.env))
    return runCli(argv, io, withCore(unavailableBuiltinCommands), undefined, migrations);
  // biome-ignore lint/style/noRestrictedImports: a composition root, built-in mode only
  const { builtinCli } = await import("../idp/index.js");
  return runCli(argv, io, withCore(builtinCli.commands), builtinCli.owners, migrations);
}
