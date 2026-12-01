import { describeRevoked, type RevokedCounts } from "../core/auth/revokeUser.js";

export type Revocation = { revoked: RevokedCounts };

// What a sign-out-everywhere, or cutting a device off, removed.
export const revocation = (counts: RevokedCounts): Revocation => ({ revoked: describeRevoked(counts) });

export const revocationLines = ({ revoked }: Revocation) =>
  "sessions" in revoked
    ? [`sessions removed: ${revoked.sessions}`]
    : [`device credentials removed: ${revoked.deviceCredentials}`];
