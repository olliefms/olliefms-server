import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db, Tx } from "../../db/client.js";
import { lockForTenant } from "../../db/locks.js";
import { device, getTenantSetting, setTenantSetting, truck, truckTablet } from "../../db/schema/index.js";
import type { FeaturesOff } from "../../features/catalog.js";
import { featuresOff } from "../../features/store.js";
import {
  choseInspections,
  type OwnTabletSettings,
  ownTabletSettings,
  type TabletSettings,
  tabletSettings,
} from "./deviceScopes.js";
import { COMPANY_TABLET_KEY } from "./devices.js";

// The company's and each truck's tablet settings. Only what was chosen is
// stored: the rest follows, from the truck to the company to the built-in
// default (src/core/auth/deviceScopes.ts).

// Named values to set; null goes back to what is above it.
export type TabletSettingsPatch = { [K in keyof TabletSettings]?: TabletSettings[K] | null | undefined };

// One writer of the company's settings at a time, so two changes at once both count.
const TABLET_SETTINGS_LOCK = 0x6f7461626c74;

function merged(own: OwnTabletSettings, patch: TabletSettingsPatch): OwnTabletSettings {
  const next: Record<string, unknown> = { ...own };
  for (const [name, value] of Object.entries(patch)) {
    if (value === null) delete next[name];
    else if (value !== undefined) next[name] = value;
  }
  return next as OwnTabletSettings;
}

export const companyTabletSettings = async (db: Pick<Db, "select">): Promise<OwnTabletSettings> =>
  ownTabletSettings(await getTenantSetting(db, COMPANY_TABLET_KEY));

export async function patchCompanyTabletSettings(tx: Tx, patch: TabletSettingsPatch) {
  await lockForTenant(tx, TABLET_SETTINGS_LOCK);
  const next = merged(await companyTabletSettings(tx), patch);
  await setTenantSetting(tx, COMPANY_TABLET_KEY, next);
  return next;
}

export type TruckTabletSettings = {
  truckId: string;
  own: OwnTabletSettings;
  company: TabletSettings;
  settings: TabletSettings;
};

async function shown(db: Pick<Db, "select">, truckId: string, own: OwnTabletSettings) {
  const company = await companyTabletSettings(db);
  const off = await featuresOff(db);
  return {
    truckId,
    own,
    company: tabletSettings(off, company),
    settings: tabletSettings(off, company, own),
  };
}

// Undefined when no truck has the id.
export async function truckTabletSettings(
  db: Pick<Db, "select">,
  truckId: string,
): Promise<TruckTabletSettings | undefined> {
  const [row] = await db
    .select({ id: truck.id, own: truckTablet.settings })
    .from(truck)
    .leftJoin(truckTablet, eq(truckTablet.truckId, truck.id))
    .where(eq(truck.id, truckId));
  return row && shown(db, truckId, ownTabletSettings(row.own));
}

// Whether the company or the truck chose inspections for its tablet, whatever
// the company switched off since.
export async function tabletChoseInspections(db: Pick<Db, "select">, truckId: string): Promise<boolean> {
  const own = (await truckTabletSettings(db, truckId))?.own;
  return choseInspections(await companyTabletSettings(db), own);
}

export async function patchTruckTabletSettings(
  tx: Tx,
  truckId: string,
  patch: TabletSettingsPatch,
): Promise<TruckTabletSettings | undefined> {
  const [known] = await tx
    .select({ id: truck.id })
    .from(truck)
    .where(eq(truck.id, truckId))
    .for("no key update");
  if (!known) return undefined;
  const before = await truckTabletSettings(tx, truckId);
  const settings = merged(before?.own ?? {}, patch);
  if (Object.keys(settings).length === 0) {
    await tx.delete(truckTablet).where(eq(truckTablet.truckId, truckId));
  } else {
    const updatedAt = new Date();
    await tx
      .insert(truckTablet)
      .values({ truckId, settings, updatedAt })
      .onConflictDoUpdate({ target: truckTablet.truckId, set: { settings, updatedAt } });
  }
  return shown(tx, truckId, settings);
}

// The trucks in service with choices of their own, which a change to the
// company's does not reach.
export async function trucksWithOwnSettings(db: Pick<Db, "select">) {
  const rows = await db
    .select({ truckId: truck.id, unitNumber: truck.unitNumber, own: truckTablet.settings })
    .from(truckTablet)
    .innerJoin(truck, eq(truck.id, truckTablet.truckId))
    .where(isNull(truck.archivedAt))
    .orderBy(truck.unitNumber, truck.id);
  return rows.map((r) => ({ ...r, own: ownTabletSettings(r.own) }));
}

// How a location is sent belongs to no feature.
const NONE_OFF: FeaturesOff = new Map();

// Of these trucks, the ones whose tablet reports its location less often while
// off its charger.
export async function slowReporting(
  db: Pick<Db, "select" | "selectDistinct">,
  truckIds: readonly string[],
): Promise<Set<string | null>> {
  if (!truckIds.length) return new Set();
  const rows = await db
    .selectDistinct({ truckId: device.truckId, own: truckTablet.settings })
    .from(device)
    .leftJoin(truckTablet, eq(truckTablet.truckId, device.truckId))
    .where(and(inArray(device.truckId, [...truckIds]), isNull(device.revokedAt)));
  const company = await companyTabletSettings(db);
  return new Set(
    rows
      .filter((r) => tabletSettings(NONE_OFF, company, r.own).locationOffCharger === "less")
      .map((r) => r.truckId),
  );
}
