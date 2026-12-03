import { coreCommands } from "../core/cli/core.js";
import { unavailableBuiltinCommands } from "./builtinCommands.js";
import { type CliIo, externalMode, runCli } from "./runner.js";

// The composition root: the commands this build registers. The built-in
// identity provider's commands, and its owner protection, come from src/idp,
// imported here only in built-in mode (OIDC_ISSUER unset). In external mode the
// module is never loaded, and its commands are known by name only, to refuse
// them. A failed import rejects, and the CLI fails.
export async function run(argv: string[], io: CliIo): Promise<number> {
  if (externalMode(io.env)) return runCli(argv, io, [unavailableBuiltinCommands, coreCommands]);
  // biome-ignore lint/style/noRestrictedImports: a composition root, built-in mode only
  const { builtinCli } = await import("../idp/index.js");
  return runCli(argv, io, [builtinCli.commands, coreCommands], builtinCli.owners);
}
