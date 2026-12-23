import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { device, deviceHealth, principal, truck } from "../db/schema/index.js";

// Which trucks' tablets have gone quiet (docs/design/silent-tablets.md). A
// tablet calls the server about every five minutes whatever it may do and
// however its company has it send its location, so any call counts as word from
// it, and how long is too long follows from what it last said of itself.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// The shortest wait for a tablet at work, however low ATTENTION_SILENT_MINUTES is.
const SHORTEST = HOUR;
// Off its charger, or nobody knows: Android lets a tablet that lies still
// answer hours apart, and a driver's ten-hour rest fits inside.
const ON_BATTERY = 12 * HOUR;
// On its charger in a truck with nothing to do: past a weekend switched off.
const IDLE = 72 * HOUR;

export type Tablet = {
  id: string;
  name: string;
  truckId: string;
  unitNumber: string;
  pairedAt: Date;
  // Null: never since it was paired.
  seenAt: Date | null;
  onPower: boolean | null;
  batteryPercent: number | null;
  unsent: number | null;
};

// Every tablet that may call the server.
export async function pairedTablets(db: Pick<Db, "select">): Promise<Tablet[]> {
  const rows = await db
    .select({
      id: device.id,
      name: device.name,
      truckId: device.truckId,
      unitNumber: truck.unitNumber,
      pairedAt: device.createdAt,
      seenAt: principal.lastSeenAt,
      onPower: deviceHealth.onPower,
      batteryPercent: deviceHealth.batteryPercent,
      unsent: deviceHealth.unsent,
      reportedAt: deviceHealth.reportedAt,
    })
    .from(device)
    .innerJoin(principal, eq(principal.id, device.id))
    .innerJoin(truck, eq(truck.id, device.truckId))
    .leftJoin(deviceHealth, eq(deviceHealth.deviceId, device.id))
    .where(and(isNull(device.revokedAt), eq(principal.status, "active"), isNull(truck.archivedAt)));
  // last_seen_at is written every few minutes at most: a report can be later.
  return rows.map(({ reportedAt, ...t }) => ({
    ...t,
    seenAt: reportedAt && (!t.seenAt || reportedAt > t.seenAt) ? reportedAt : t.seenAt,
  }));
}

export const lastWord = (t: Tablet) => t.seenAt ?? t.pairedAt;

// The one of a truck's tablets heard from last.
export const latestOf = (tablets: readonly Tablet[]): Tablet | undefined =>
  tablets.reduce<Tablet | undefined>((a, b) => (a && lastWord(a) >= lastWord(b) ? a : b), undefined);

// When a tablet's silence became too long, or null while it has not.
// `workFrom`: since when its truck has had work to do and it should have been
// heard; null when there is none, or another tablet of the truck speaks for it.
export function quietSince(t: Tablet, workFrom: Date | null, silentMinutes: number, now: Date): Date | null {
  const wait = Math.max(silentMinutes * MINUTE, SHORTEST);
  const at = workFrom
    ? Math.max(lastWord(t).getTime(), workFrom.getTime()) +
      (t.onPower === true ? wait : Math.max(wait, ON_BATTERY))
    : // Off its charger with no work, it is put away or has run flat.
      t.onPower === true
      ? lastWord(t).getTime() + Math.max(wait, IDLE)
      : Number.POSITIVE_INFINITY;
  return at <= now.getTime() ? new Date(at) : null;
}
