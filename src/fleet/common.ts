import { eq } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { terminal } from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { terminalUnavailable } from "../http/problems.js";
import type { DRIVER_KIND } from "./kinds.js";

// What driver and asset writes share (src/drivers/store.ts, src/assets/store.ts).

// Held until commit by every write to a driver, truck, trailer, seat or hitch,
// so who sits where, what is hooked to what, and whether a record is archived
// are decided by one writer at a time.
export const FLEET_WRITE_LOCK = 0x6f6c6c66;

export const lockFleet = (tx: Tx) => lockForTenant(tx, FLEET_WRITE_LOCK);

// The terminal a driver or asset is to be based at. One named must exist and,
// when active is asked for, not be archived. None named on create: the
// default terminal, or none when there is no terminal yet. Share locked, so
// archiving the terminal waits for this transaction and then sees the record.
export async function terminalFor(
  tx: Tx,
  terminalId: string | null,
  active: boolean,
): Promise<string | null> {
  if (terminalId === null) return null;
  const [at] = await tx
    .select({ archivedAt: terminal.archivedAt })
    .from(terminal)
    .where(eq(terminal.id, terminalId))
    .for("share");
  if (!at) throw terminalUnavailable("No terminal has this id");
  if (active && at.archivedAt !== null)
    throw terminalUnavailable("The terminal is archived; restore it first");
  return terminalId;
}

// The date where the fleet is at a moment: in the default terminal's time
// zone, or UTC when there is no default terminal. YYYY-MM-DD.
export async function fleetToday(tx: Pick<Tx, "select">, now: Date): Promise<string> {
  return new Intl.DateTimeFormat("en-CA", { timeZone: await fleetZone(tx) }).format(now);
}

// The fleet's time zone: the default terminal's, or UTC when there is none.
export async function fleetZone(tx: Pick<Tx, "select">): Promise<string> {
  const [home] = await tx
    .select({ timezone: terminal.timezone })
    .from(terminal)
    .where(eq(terminal.isDefault, true));
  return home?.timezone ?? "UTC";
}

export async function defaultTerminalId(tx: Tx): Promise<string | null> {
  const [row] = await tx
    .select({ id: terminal.id })
    .from(terminal)
    .where(eq(terminal.isDefault, true))
    .for("share");
  return row?.id ?? null;
}

export type FleetKind = typeof DRIVER_KIND | "truck" | "trailer";

export const fleetEvent = (
  tx: Tx,
  actor: SignedIn,
  kind: FleetKind,
  type: "created" | "updated" | "deleted",
  id: string,
  payload: Record<string, unknown>,
) => writeEvent(tx, { type: `${kind}.${type}`, entityKind: kind, entityId: id, actor, payload });
