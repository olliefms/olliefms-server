import { and, desc, inArray, isNotNull, sql } from "drizzle-orm";
import type { ConnectedProgram } from "../core/auth/public.js";
import type { Db, Tx } from "../db/client.js";
import { oauthClient } from "../db/schema/index.js";

// A client an administrator registered has the name they gave it. Any other
// chose its own, so the name never stands alone: with the host of the address
// that identifies it, which it cannot choose, or marked as unverified.
export function clientLabel(clientId: string, client: { name: string | null; kind: string }): string | null {
  const name = client.name?.trim() || null;
  if (client.kind === "metadata") {
    const host = URL.canParse(clientId) ? new URL(clientId).host : null;
    if (!host) return null;
    return name ? `${name} (${host})` : host;
  }
  if (client.kind === "dynamic") return name ? `${name} (unverified)` : null;
  return name;
}

// This tenant's clients among the ids, by the name to show for each. One with
// no name to show, or no longer registered, is left out.
export async function clientNames(db: Db, clientIds: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!clientIds.length) return names;
  const rows = await db
    .select({ clientId: oauthClient.clientId, name: oauthClient.name, kind: oauthClient.kind })
    .from(oauthClient)
    .where(inArray(oauthClient.clientId, [...clientIds]));
  for (const row of rows) {
    const label = clientLabel(row.clientId, row);
    if (label) names.set(row.clientId, label);
  }
  return names;
}

export async function connectedPrograms(tx: Pick<Tx, "select">, limit: number): Promise<ConnectedProgram[]> {
  const rows = await tx
    .select({ clientId: oauthClient.clientId, kind: oauthClient.kind, lastUsedAt: oauthClient.lastUsedAt })
    .from(oauthClient)
    .where(
      and(
        isNotNull(oauthClient.lastUsedAt),
        sql`not coalesce(${oauthClient.skipConsent}, false)`,
        sql`not coalesce(${oauthClient.disabled}, false)`,
      ),
    )
    .orderBy(desc(oauthClient.lastUsedAt))
    .limit(limit);
  return rows.map(({ clientId, kind, lastUsedAt }) => ({
    kind,
    site: kind === "metadata" && URL.canParse(clientId) ? new URL(clientId).host : null,
    lastUsedAt: lastUsedAt as Date,
  }));
}
