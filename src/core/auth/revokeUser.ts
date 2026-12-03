// What cutting a principal off removed: a built-in account's sessions and
// refresh tokens (and on a disable its consents), or a device's bearers.
export type RevokedCounts =
  | { sessions: number; refreshTokens: number; consents?: number }
  | { deviceCredentials: number };

// The counts as the CLI and admin_audit record them.
export const describeRevoked = (counts: RevokedCounts): RevokedCounts => ({ ...counts });

export const NOTHING_REVOKED: Readonly<RevokedCounts> = Object.freeze({ sessions: 0, refreshTokens: 0 });
