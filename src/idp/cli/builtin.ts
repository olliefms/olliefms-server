import type { CommandModule } from "../../cli/runner.js";
import { idpCommands } from "./idp.js";
import { createOwner } from "./owner.js";
import { serviceAccountCommands } from "./serviceAccount.js";
import { userCommands } from "./user.js";

// The commands that manage the built-in accounts. Each is refused in external
// mode, where the identity provider holds the accounts.
export const builtinUserCommands: CommandModule = {
  commands: [createOwner, ...userCommands, ...idpCommands, ...serviceAccountCommands].map((command) => ({
    ...command,
    builtinOnly: true,
  })),
};
