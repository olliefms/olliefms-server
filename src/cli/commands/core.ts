import type { CommandModule } from "../runner.js";
import { oidcCommands } from "./oidc.js";
import { principalCommands } from "./principal.js";

// The commands of the core: the local principal directory and the trusted
// issuer. They work in either mode, except oidc verify (external mode).
export const coreCommands: CommandModule = {
  commands: [...principalCommands, ...oidcCommands],
};
