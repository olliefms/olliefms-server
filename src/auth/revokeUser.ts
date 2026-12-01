import { and, asc, eq, isNull } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { deviceSessions, session as sessionTable } from "../db/schema/index.js";
import { type RevokedCounts, revokeDeviceTree } from "./deviceSessions.js";

// The user's live device rows, locked in id order. Take these before touching a
// passkey or an API key: a device revoke holds its device row while it deletes them.
export async function lockUserDevices(tx: Tx, userId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: deviceSessions.id })
    .from(deviceSessions)
    .where(and(eq(deviceSessions.userId, userId), isNull(deviceSessions.revokedAt)))
    .orderBy(asc(deviceSessions.id))
    .for("update");
  return rows.map((row) => row.id);
}

// The counts as the CLI and admin_audit record them.
export const describeRevoked = (counts: RevokedCounts) => ({
  sessions: counts.sessions,
  deviceSessions: counts.devices,
  passkeys: counts.passkeys,
  apiKeys: counts.apiKeys,
});

export const NOTHING_REVOKED: Readonly<RevokedCounts> = Object.freeze({
  devices: 0,
  sessions: 0,
  apiKeys: 0,
  passkeys: 0,
});

// Signs the user out everywhere: revokes every device with its cascade, then
// deletes every session. API keys and passkeys that no device created stay.
export async function revokeUserCredentials(tx: Tx, userId: string): Promise<RevokedCounts> {
  const total: RevokedCounts = { devices: 0, sessions: 0, apiKeys: 0, passkeys: 0 };
  // Read again until none is left, so a device enrolled meanwhile is revoked too.
  for (let ids = await lockUserDevices(tx, userId); ids.length; ids = await lockUserDevices(tx, userId)) {
    for (const id of ids) {
      const revoked = await revokeDeviceTree(tx, id);
      total.devices += revoked.devices;
      total.sessions += revoked.sessions;
      total.apiKeys += revoked.apiKeys;
      total.passkeys += revoked.passkeys;
    }
  }
  const sessions = await tx
    .delete(sessionTable)
    .where(eq(sessionTable.userId, userId))
    .returning({ id: sessionTable.id });
  total.sessions += sessions.length;
  return total;
}
