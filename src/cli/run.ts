import { coreCommands } from "../core/cli/core.js";
import { builtinUserCommands } from "../idp/cli/builtin.js";
import { type CliIo, runCli } from "./runner.js";

// The composition root: the commands this build registers.
export function run(argv: string[], io: CliIo): Promise<number> {
  return runCli(argv, io, [builtinUserCommands, coreCommands]);
}
