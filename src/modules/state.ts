import { eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { moduleState } from "../db/schema/index.js";

// The only code that writes module_state (src/db/schema/module.ts).

export type ModuleStateRow = typeof moduleState.$inferSelect;

// A row for each loaded module that has none yet, disabled.
export async function ensureStates(db: Db | Tx, names: readonly string[]): Promise<void> {
  if (!names.length) return;
  await db
    .insert(moduleState)
    .values(names.map((name) => ({ name })))
    .onConflictDoNothing();
}

export async function findState(db: Db | Tx, name: string): Promise<ModuleStateRow | undefined> {
  const [row] = await db.select().from(moduleState).where(eq(moduleState.name, name));
  return row;
}

export async function statesOf(db: Db | Tx, names: readonly string[]): Promise<Map<string, ModuleStateRow>> {
  if (!names.length) return new Map();
  const rows = await db
    .select()
    .from(moduleState)
    .where(inArray(moduleState.name, [...names]));
  return new Map(rows.map((r) => [r.name, r]));
}

// The row, locked for the rest of the transaction.
export async function lockState(tx: Tx, name: string): Promise<ModuleStateRow | undefined> {
  const [row] = await tx.select().from(moduleState).where(eq(moduleState.name, name)).for("update");
  return row;
}

// Enabling a disabled module starts its event cursor at the newest event, so
// it never receives what happened before (or while it was off), and clears a
// stopped delivery. Returns whether anything changed.
export async function setEnabled(tx: Tx, name: string, enabled: boolean): Promise<boolean> {
  const row = await lockState(tx, name);
  if (!row) throw new Error(`module_state has no row for ${name}`);
  if (row.enabled === enabled) return false;
  await tx
    .update(moduleState)
    .set(
      enabled
        ? {
            enabled,
            eventCursor: sql`(select coalesce(max(id), 0) from events)`,
            deliveryError: null,
          }
        : { enabled },
    )
    .where(eq(moduleState.name, name));
  return true;
}

export async function saveSettings(
  tx: Tx,
  name: string,
  settings: Record<string, unknown>,
  secrets: Record<string, string>,
): Promise<void> {
  await tx.update(moduleState).set({ settings, secrets }).where(eq(moduleState.name, name));
}

export async function saveConnection(
  tx: Tx,
  name: string,
  connection: { credentials: string; account: string | null } | null,
): Promise<void> {
  await tx
    .update(moduleState)
    .set(
      connection
        ? {
            credentials: connection.credentials,
            connectionStatus: "connected",
            connectionAccount: connection.account,
            connectionError: null,
            connectedAt: new Date(),
          }
        : {
            credentials: null,
            connectionStatus: "not_connected",
            connectionAccount: null,
            connectionError: null,
            connectedAt: null,
          },
    )
    .where(eq(moduleState.name, name));
}

// The module says its connection no longer works. Only a connected module's
// status changes; the credentials stay until an administrator reconnects or
// disconnects.
export async function markConnectionFailed(db: Db, name: string, reason: string): Promise<void> {
  await db
    .update(moduleState)
    .set({ connectionStatus: "error", connectionError: reason.slice(0, 500) })
    .where(sql`${moduleState.name} = ${name} and ${moduleState.credentials} is not null`);
}

// Moves the cursor forward, never back: a delivery whose claim lapsed and was
// taken over must not rewind the one that took it.
export async function advanceCursor(db: Db, name: string, to: number): Promise<void> {
  await db
    .update(moduleState)
    .set({ eventCursor: sql`greatest(coalesce(${moduleState.eventCursor}, 0), ${to})` })
    .where(eq(moduleState.name, name));
}

export async function setDeliveryError(db: Db | Tx, name: string, error: string | null): Promise<void> {
  await db
    .update(moduleState)
    .set({ deliveryError: error === null ? null : error.slice(0, 500) })
    .where(eq(moduleState.name, name));
}
