import { eq } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { fleet, getTenantSetting, terminal } from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { fleetUnavailable, terminalUnavailable } from "../http/problems.js";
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

// The group (src/fleets) a driver or asset is to run with. One named must exist
// and not be archived. Read under the fleet lock, which archiving one takes too.
export async function assertFleetOpen(tx: Tx, fleetId: string): Promise<void> {
  const [group] = await tx.select({ archivedAt: fleet.archivedAt }).from(fleet).where(eq(fleet.id, fleetId));
  if (!group) throw fleetUnavailable("No fleet has this id");
  if (group.archivedAt !== null) throw fleetUnavailable("The fleet is archived; restore it first");
}

// The date where the company is at a moment, in its time zone (fleetZone).
// YYYY-MM-DD.
export async function fleetToday(tx: Pick<Tx, "select">, now: Date): Promise<string> {
  return new Intl.DateTimeFormat("en-CA", { timeZone: await fleetZone(tx) }).format(now);
}

export const COMPANY_TIME_ZONE_SETTING = "company.time_zone";

// The company's time zone and where it comes from: its own setting, else the
// default terminal's, else UTC. The only place that decides it.
export async function companyZone(
  tx: Pick<Tx, "select">,
): Promise<{ zone: string; source: "company" | "terminal" | "default" }> {
  const own = await getTenantSetting<string>(tx, COMPANY_TIME_ZONE_SETTING);
  if (own) return { zone: own, source: "company" };
  const [home] = await tx
    .select({ timezone: terminal.timezone })
    .from(terminal)
    .where(eq(terminal.isDefault, true));
  return home ? { zone: home.timezone, source: "terminal" } : { zone: "UTC", source: "default" };
}

export async function fleetZone(tx: Pick<Tx, "select">): Promise<string> {
  return (await companyZone(tx)).zone;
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
