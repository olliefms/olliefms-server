import { and, desc, eq, gt, inArray, lte } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { agentLink } from "../db/schema/index.js";

// The sealed contents of links that agents hand out (docs/operations/agents.md,
// "Links to files"). The MCP server seals and opens them; here they are a name
// and a text nobody can read.

export const LINK_LIFE_MS = 15 * 60_000;
export const LINKS_EACH = 200;

// Null when somebody else holds that name.
export async function keepLink(
  tx: Tx,
  link: { name: string; sealed: string; principalId: string; until: Date },
  now = new Date(),
): Promise<Date | null> {
  const { name, sealed, principalId } = link;
  const expiresAt = new Date(Math.min(link.until.getTime(), now.getTime() + LINK_LIFE_MS));
  await tx.delete(agentLink).where(and(eq(agentLink.name, name), lte(agentLink.expiresAt, now)));
  // The same request again, after no answer, is the same link.
  const [kept] = await tx
    .insert(agentLink)
    .values({ name, sealed, principalId, createdAt: now, expiresAt })
    .onConflictDoUpdate({
      target: [agentLink.name, agentLink.tenantId],
      set: { sealed, createdAt: now, expiresAt },
      setWhere: eq(agentLink.principalId, principalId),
    })
    .returning({ expiresAt: agentLink.expiresAt });
  if (!kept) return null;
  // The oldest give way, so nobody fills the table.
  await tx
    .delete(agentLink)
    .where(
      inArray(
        agentLink.name,
        tx
          .select({ name: agentLink.name })
          .from(agentLink)
          .where(eq(agentLink.principalId, principalId))
          .orderBy(desc(agentLink.createdAt), desc(agentLink.name))
          .offset(LINKS_EACH),
      ),
    );
  return kept.expiresAt;
}

export async function openLink(db: Db, name: string, now = new Date()) {
  const [found] = await db
    .select({ sealed: agentLink.sealed, expiresAt: agentLink.expiresAt })
    .from(agentLink)
    .where(and(eq(agentLink.name, name), gt(agentLink.expiresAt, now)));
  return found;
}

export async function endLink(db: Db, name: string, principalId: string): Promise<void> {
  await db.delete(agentLink).where(and(eq(agentLink.name, name), eq(agentLink.principalId, principalId)));
}

export async function pruneLinks(db: Pick<Db, "delete">, now: Date): Promise<void> {
  await db.delete(agentLink).where(lte(agentLink.expiresAt, now));
}
