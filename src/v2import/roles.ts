// The roles v2 stored on its people, which built-in sign-in happens to share.
// They only go into the "user add" commands the report suggests: nothing here
// decides access, and the core names roles nowhere else
// (test/unit/boundary.test.ts).
const OFFICE_ROLES = ["owner", "fleet_manager", "dispatcher"];

export const officeRole = (role: unknown): string => OFFICE_ROLES.find((r) => r === role) ?? "dispatcher";
