import { gte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { getTenantSetting, principal, setTenantSetting } from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { formatInZone } from "../loads/time.js";
import { raiseFromJob } from "../notifications/raise.js";
import { needsAttention } from "./store.js";

// tablet.silent, riding the hourly compliance scan at any hour: a truck is at
// work and its tablet has gone quiet (docs/design/silent-tablets.md). Said
// once for each silence, whatever trips it lasts through.

const SCAN_KEY = "tablet_scan";
const HOUR = 3600_000;
// Silent since before this is not news: an upgrade tells nobody of old ones.
const NEWS = 24 * HOUR;
// A longer gap between scans: the server itself was away, and every tablet with
// it. They get a while to call again.
const AWAY = 1.25 * HOUR;
const COME_BACK = HOUR / 2;

type Scanned = { at: string; back: string };

export async function scanTablets(db: Db, now = new Date()): Promise<number> {
  const before = await getTenantSetting<Scanned>(db, SCAN_KEY);
  const at = now.toISOString();
  const away =
    !before ||
    now.getTime() - Date.parse(before.at) > AWAY ||
    // Nobody at all has called since: jobs ran, but the server could not be reached.
    !(await db.$count(principal, gte(principal.lastSeenAt, new Date(before.at))));
  const back = away ? at : before.back;
  await setTenantSetting(db, SCAN_KEY, { at, back } satisfies Scanned);
  if (now.getTime() - Date.parse(back) < COME_BACK) return 0;
  const items = await needsAttention(db, ["trips"], { now, planHours: false });
  const silentTrips = new Set(items.filter((i) => i.kind === "trip_silent").map((i) => i.key));
  const zone = await fleetZone(db);
  let raised = 0;
  for (const i of items) {
    const [truck, trip] = i.related;
    // Without a trip under way it waits in the list.
    if (i.kind !== "tablet_silent" || trip?.type !== "trip" || !truck || !i.dueAt) continue;
    if (now.getTime() - i.dueAt.getTime() > NEWS) continue;
    const seenAt = i.facts.tabletSeenAt ?? null;
    await raiseFromJob(db, {
      type: "tablet.silent",
      entity: { kind: i.subject.type, id: i.subject.id },
      data: {
        deviceId: i.subject.id,
        deviceName: i.subject.label,
        truckId: truck.id,
        truckNumber: truck.label,
        tripId: trip.id,
        tripNumber: trip.label,
        driverName: i.related.find((r) => r.type === DRIVER_KIND)?.label ?? null,
        seenAt: seenAt && formatInZone(new Date(seenAt), zone),
        onPower: i.facts.tabletOnPower ?? null,
        batteryPercent: i.facts.tabletBatteryPercent ?? null,
        unsent: i.facts.tabletUnsent ?? null,
        tripSilent: !!i.unless && silentTrips.has(i.unless),
      },
      // It speaks of the trip, so only to those who read every trip.
      target: { kind: "trip", owners: i.owners ?? { driverProfileIds: [], truckId: null }, who: "office" },
      key: `tablet.silent:${i.subject.id}:${seenAt ?? "never"}`,
    });
    raised++;
  }
  return raised;
}
