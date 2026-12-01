import type { CommandModule } from "../runner.js";
import { createOwner } from "./owner.js";
import { userCommands } from "./user.js";

// The commands that manage the built-in accounts.
export const builtinUserCommands: CommandModule = { commands: [createOwner, ...userCommands] };
