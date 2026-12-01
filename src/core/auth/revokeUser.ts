// What cutting a principal off removed: a built-in account's sessions, or a
// device's bearers.
export type RevokedCounts = { sessions: number } | { deviceCredentials: number };

// The counts as the CLI and admin_audit record them.
export const describeRevoked = (counts: RevokedCounts): RevokedCounts => ({ ...counts });

export const NOTHING_REVOKED: Readonly<RevokedCounts> = Object.freeze({ sessions: 0 });
