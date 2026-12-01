import { eq } from "drizzle-orm";
import type { Tx } from "../../db/client.js";
import { session as sessionTable } from "../../db/schema/index.js";

// What cutting a principal off removed: a built-in account's sessions, or a
// device's bearers.
export type RevokedCounts = { sessions: number } | { deviceCredentials: number };

// The counts as the CLI and admin_audit record them.
export const describeRevoked = (counts: RevokedCounts): RevokedCounts => ({ ...counts });

export const NOTHING_REVOKED: Readonly<RevokedCounts> = Object.freeze({ sessions: 0 });

// Signs the user out everywhere: deletes every session. Passkeys stay.
export async function revokeUserCredentials(tx: Tx, userId: string): Promise<{ sessions: number }> {
  const sessions = await tx
    .delete(sessionTable)
    .where(eq(sessionTable.userId, userId))
    .returning({ id: sessionTable.id });
  return { sessions: sessions.length };
}
