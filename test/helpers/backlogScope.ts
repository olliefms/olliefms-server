import { registerModuleScopes } from "../../src/core/auth/scopes.js";

// No core scope is in the backlog, but the catalog still allows one, and
// everything that hands out scopes must refuse it. This one is a stand-in:
// importing the file registers it for the test file's own process.
export const BACKLOG_SCOPE = "testing.backlog:read";

const def = { description: "Nothing yet", reach: "all", defaultRoles: [], backlog: true } as const;
registerModuleScopes("testing", { [BACKLOG_SCOPE]: def });
