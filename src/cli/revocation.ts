import { describeRevoked, type RevokedCounts } from "../core/auth/revokeUser.js";

export type Revocation = { revoked: RevokedCounts };

// What a sign-out-everywhere, or cutting a device off, removed.
export const revocation = (counts: RevokedCounts): Revocation => ({ revoked: describeRevoked(counts) });

export const revocationLines = ({ revoked }: Revocation) =>
  "sessions" in revoked
    ? [
        `sessions removed: ${revoked.sessions}`,
        `refresh tokens removed: ${revoked.refreshTokens}`,
        ...(revoked.consents !== undefined ? [`consents removed: ${revoked.consents}`] : []),
      ]
    : [`device credentials removed: ${revoked.deviceCredentials}`];
