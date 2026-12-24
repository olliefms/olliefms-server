import { eq, like } from "drizzle-orm";
import {
  type Config,
  GEOFENCE_MODES,
  type GeofenceMode,
  HOS_CYCLES,
  HOS_POSITION_MODES,
  HOS_SPLIT_MODES,
  type HosCycle,
  type HosPositionMode,
  type HosSplitMode,
  MILES_FILL_MODES,
  type MilesFillMode,
} from "../config.js";
import type { Db } from "../db/client.js";
import { tenantSetting } from "../db/schema/index.js";
import { currentTenantId } from "./context.js";
import { onTenantGone } from "./urls.js";

// Fleet-level tunables a tenant may set for itself (decision T15,
// docs/operations/tenancy.md "Settings per tenant"). Each one is an
// environment variable that sets the instance's value; a tenant's own value,
// set with `olliefms tenant settings set`, wins for that tenant. Everything
// else in the environment (database, storage, proxies, modules, jobs,
// retention, rate limits) is the instance's alone.

export type Tunables = {
  geofence: GeofenceMode;
  geofenceRadiusMeters: number;
  geofenceDwellSeconds: number;
  runningLateMinutes: number;
  complianceNoticeDays: number[];
  trackingExpireAfterDeliveryDays: number;
  trackingMaxDays: number;
  maintenanceDueSoonDays: number;
  maintenanceDueSoonMiles: number;
  maintenanceDueSoonEngineHours: number;
  hosCycle: HosCycle;
  hosAverageSpeedMph: number;
  hosServiceMinutes: number;
  hosPreTripMinutes: number;
  hosSplitSleeper: HosSplitMode;
  hosFromPositions: HosPositionMode;
  attentionSilentMinutes: number;
  attentionFreeMinutes: number;
  attentionPickupHours: number;
  milesFill: MilesFillMode;
};

type Def = {
  field: keyof Tunables;
  // What it means, for `tenant settings list`.
  summary: string;
  // The value as typed, or a message saying what is allowed.
  parse(raw: string): { value: unknown } | { error: string };
  // Takes what parse gave.
  show(value: never): string;
};

const whole =
  (min: number, max: number) =>
  (raw: string): { value: number } | { error: string } => {
    const n = Number(raw);
    return /^\d+$/.test(raw) && n >= min && n <= max
      ? { value: n }
      : { error: `must be a whole number from ${min} to ${max}` };
  };

// Keyed by the environment variable's name, which is the setting's name too.
export const TENANT_TUNABLES = {
  GEOFENCE: {
    field: "geofence",
    summary: "on fills arrival and departure times from positions, arrival only arrivals, off neither",
    parse: (raw) =>
      (GEOFENCE_MODES as readonly string[]).includes(raw)
        ? { value: raw as GeofenceMode }
        : { error: "must be on, arrival or off" },
    show: (v: GeofenceMode) => v,
  },
  GEOFENCE_RADIUS_METERS: {
    field: "geofenceRadiusMeters",
    summary: "the geofence radius of a facility that sets none",
    parse: whole(50, 5000),
    show: String,
  },
  GEOFENCE_DWELL_SECONDS: {
    field: "geofenceDwellSeconds",
    summary: "how long a truck stays inside or outside before a time is written",
    parse: whole(0, 3600),
    show: String,
  },
  RUNNING_LATE_NOTIFY_MINUTES: {
    field: "runningLateMinutes",
    summary: "minutes late an ETA must put a stop before trip.running_late is raised",
    parse: whole(1, 1440),
    show: String,
  },
  COMPLIANCE_NOTICE_DAYS: {
    field: "complianceNoticeDays",
    summary: "days before a compliance date that compliance.expiring is raised, comma separated",
    parse: (raw) => {
      const days = raw
        .split(",")
        .map((d) => d.trim())
        .filter((d) => d !== "");
      if (!days.length || days.length > 10 || days.some((d) => !/^\d+$/.test(d) || Number(d) > 365))
        return { error: "must be up to 10 whole numbers from 0 to 365, comma separated" };
      return { value: [...new Set(days.map(Number))].sort((a, b) => b - a) };
    },
    show: (v: number[]) => v.join(","),
  },
  TRACKING_EXPIRE_AFTER_DELIVERY_DAYS: {
    field: "trackingExpireAfterDeliveryDays",
    summary: "days after a load's final delivery that its tracking links stop working",
    parse: whole(0, 90),
    show: String,
  },
  TRACKING_MAX_DAYS: {
    field: "trackingMaxDays",
    summary: "days after it is made that a tracking link stops working, whatever else",
    parse: whole(1, 365),
    show: String,
  },
  MAINTENANCE_DUE_SOON_DAYS: {
    field: "maintenanceDueSoonDays",
    summary: "days before a maintenance service falls due that it counts as due soon",
    parse: whole(0, 365),
    show: String,
  },
  MAINTENANCE_DUE_SOON_MILES: {
    field: "maintenanceDueSoonMiles",
    summary: "miles before a maintenance service falls due that it counts as due soon",
    parse: whole(0, 100000),
    show: String,
  },
  MAINTENANCE_DUE_SOON_ENGINE_HOURS: {
    field: "maintenanceDueSoonEngineHours",
    summary: "engine hours before a maintenance service falls due that it counts as due soon",
    parse: whole(0, 10000),
    show: String,
  },
  HOS_CYCLE: {
    field: "hosCycle",
    summary: "the on-duty limit: 70_8 (70 hours in 8 days) or 60_7 (60 hours in 7 days)",
    parse: (raw) =>
      (HOS_CYCLES as readonly string[]).includes(raw)
        ? { value: raw as HosCycle }
        : { error: "must be 70_8 or 60_7" },
    show: (v: HosCycle) => v,
  },
  HOS_AVERAGE_SPEED_MPH: {
    field: "hosAverageSpeedMph",
    summary: "the average speed an hours of service plan drives at",
    parse: whole(20, 75),
    show: String,
  },
  HOS_SERVICE_MINUTES: {
    field: "hosServiceMinutes",
    summary: "minutes a plan allows at a pickup, delivery, relay or empty move with no history",
    parse: whole(0, 1440),
    show: String,
  },
  HOS_PRE_TRIP_MINUTES: {
    field: "hosPreTripMinutes",
    summary: "on-duty minutes a plan allows before driving after a 10-hour rest",
    parse: whole(0, 120),
    show: String,
  },
  HOS_SPLIT_SLEEPER: {
    field: "hosSplitSleeper",
    summary:
      "suggest a split sleeper berth where it makes a plan on time that is late without: suggest or off",
    parse: (raw) =>
      (HOS_SPLIT_MODES as readonly string[]).includes(raw)
        ? { value: raw as HosSplitMode }
        : { error: "must be suggest or off" },
    show: (v: HosSplitMode) => v,
  },
  HOS_FROM_POSITIONS: {
    field: "hosFromPositions",
    summary: "carry hours entered on from what the driver's truck was seen to do since: on or off",
    parse: (raw) =>
      (HOS_POSITION_MODES as readonly string[]).includes(raw)
        ? { value: raw as HosPositionMode }
        : { error: "must be on or off" },
    show: (v: HosPositionMode) => v,
  },
  ATTENTION_SILENT_MINUTES: {
    field: "attentionSilentMinutes",
    summary:
      "minutes with no word from a trip under way, or from the tablet of a truck at work, before it needs attention",
    parse: whole(15, 1440),
    show: String,
  },
  ATTENTION_FREE_MINUTES: {
    field: "attentionFreeMinutes",
    summary: "minutes a truck is held at a stop before it needs attention",
    parse: whole(0, 1440),
    show: String,
  },
  ATTENTION_PICKUP_HOURS: {
    field: "attentionPickupHours",
    summary:
      "hours before pickup that a load with no trip, or a trip with no truck or driver, needs attention",
    parse: whole(1, 336),
    show: String,
  },
  MILES_FILL: {
    field: "milesFill",
    summary:
      "auto fills in the miles nobody entered on trips and loads from a routing service, all from the built-in map too, suggest only shows them",
    parse: (raw) =>
      (MILES_FILL_MODES as readonly string[]).includes(raw)
        ? { value: raw as MilesFillMode }
        : { error: "must be auto, all or suggest" },
    show: (v: MilesFillMode) => v,
  },
} as const satisfies { [name: string]: Def };

export type TunableName = keyof typeof TENANT_TUNABLES;
export const TUNABLE_NAMES = Object.keys(TENANT_TUNABLES) as TunableName[];

const PREFIX = "tunable:";
const keyOf = (name: TunableName) => `${PREFIX}${name}`;

// The instance's values, from the config, set when the app or the CLI is built.
let instance: Tunables = {
  geofence: "on",
  geofenceRadiusMeters: 400,
  geofenceDwellSeconds: 120,
  runningLateMinutes: 30,
  complianceNoticeDays: [30, 7, 0],
  trackingExpireAfterDeliveryDays: 7,
  trackingMaxDays: 60,
  maintenanceDueSoonDays: 14,
  maintenanceDueSoonMiles: 1000,
  maintenanceDueSoonEngineHours: 50,
  hosCycle: "70_8",
  hosAverageSpeedMph: 50,
  hosServiceMinutes: 120,
  hosPreTripMinutes: 15,
  hosSplitSleeper: "suggest",
  hosFromPositions: "on",
  attentionSilentMinutes: 240,
  attentionFreeMinutes: 120,
  attentionPickupHours: 48,
  milesFill: "auto",
};
export function setInstanceTunables(values: Tunables): void {
  instance = { ...values, complianceNoticeDays: [...values.complianceNoticeDays] };
  cache.clear();
}
// Sections a partial config (unit tests) leaves out keep the values held.
export function setInstanceTunablesFrom(config: {
  positions?: Partial<Config["positions"]>;
  notifications?: Partial<Config["notifications"]>;
  tracking?: Partial<Config["tracking"]>;
  maintenance?: Partial<Config["maintenance"]>;
  hos?: Partial<Config["hos"]>;
  attention?: Partial<Config["attention"]>;
  miles?: Partial<Config["miles"]>;
}): void {
  const p = config.positions ?? {};
  const n = config.notifications ?? {};
  const t = config.tracking ?? {};
  const m = config.maintenance ?? {};
  const h = config.hos ?? {};
  const a = config.attention ?? {};
  setInstanceTunables({
    geofence: p.geofence ?? instance.geofence,
    geofenceRadiusMeters: p.geofenceRadiusMeters ?? instance.geofenceRadiusMeters,
    geofenceDwellSeconds: p.geofenceDwellSeconds ?? instance.geofenceDwellSeconds,
    runningLateMinutes: n.runningLateMinutes ?? instance.runningLateMinutes,
    complianceNoticeDays: n.complianceNoticeDays ?? instance.complianceNoticeDays,
    trackingExpireAfterDeliveryDays: t.expireAfterDeliveryDays ?? instance.trackingExpireAfterDeliveryDays,
    trackingMaxDays: t.maxDays ?? instance.trackingMaxDays,
    maintenanceDueSoonDays: m.dueSoonDays ?? instance.maintenanceDueSoonDays,
    maintenanceDueSoonMiles: m.dueSoonMiles ?? instance.maintenanceDueSoonMiles,
    maintenanceDueSoonEngineHours: m.dueSoonEngineHours ?? instance.maintenanceDueSoonEngineHours,
    hosCycle: h.cycle ?? instance.hosCycle,
    hosAverageSpeedMph: h.averageSpeedMph ?? instance.hosAverageSpeedMph,
    hosServiceMinutes: h.serviceMinutes ?? instance.hosServiceMinutes,
    hosPreTripMinutes: h.preTripMinutes ?? instance.hosPreTripMinutes,
    hosSplitSleeper: h.splitSleeper ?? instance.hosSplitSleeper,
    hosFromPositions: h.fromPositions ?? instance.hosFromPositions,
    attentionSilentMinutes: a.silentMinutes ?? instance.attentionSilentMinutes,
    attentionFreeMinutes: a.freeMinutes ?? instance.attentionFreeMinutes,
    attentionPickupHours: a.pickupHours ?? instance.attentionPickupHours,
    milesFill: config.miles?.fill ?? instance.milesFill,
  });
}
export function instanceTunables(): Tunables {
  return instance;
}

// Read on hot paths (every position write), so each process keeps a tenant's
// overrides for ten seconds: a change reaches every instance within that.
const TTL_MS = 10_000;
const cache = new Map<string, { at: number; overrides: Partial<Tunables> }>();
onTenantGone(({ id }) => cache.delete(id));

export function forgetTunables(): void {
  cache.clear();
}

async function overridesOf(db: Pick<Db, "select">): Promise<Partial<Tunables>> {
  const rows = await db
    .select({ key: tenantSetting.key, value: tenantSetting.value })
    .from(tenantSetting)
    .where(like(tenantSetting.key, `${PREFIX}%`));
  const out: Partial<Tunables> = {};
  for (const row of rows) {
    const name = row.key.slice(PREFIX.length) as TunableName;
    const def: Def | undefined = TENANT_TUNABLES[name];
    // Stored as a JSON string; the jsonb mapping may hand back "800" as 800.
    const raw = typeof row.value === "number" ? String(row.value) : row.value;
    if (!def || typeof raw !== "string") continue;
    // A value stored by a newer or older build that this one no longer
    // accepts is ignored, never fatal.
    const parsed = def.parse(raw);
    if ("value" in parsed) (out as Record<string, unknown>)[def.field] = parsed.value;
  }
  return out;
}

// The current tenant's own values, for a caller holding the instance's in a
// config of its own.
export async function tenantOverrides(db: Pick<Db, "select">, now = Date.now()): Promise<Partial<Tunables>> {
  const tenant = currentTenantId();
  if (tenant === undefined) return {};
  const held = cache.get(tenant);
  if (held && now - held.at < TTL_MS) return held.overrides;
  const overrides = await overridesOf(db);
  cache.set(tenant, { at: now, overrides });
  return overrides;
}

// The current tenant's tunables: its own values over the instance's.
export async function tenantTunables(db: Pick<Db, "select">, now = Date.now()): Promise<Tunables> {
  return { ...instance, ...(await tenantOverrides(db, now)) };
}

// What `tenant settings list` shows: each setting, the tenant's value if it
// has one, and the instance's.
export async function describeTunables(db: Pick<Db, "select">) {
  const own = await overridesOf(db);
  return TUNABLE_NAMES.map((name) => {
    const def = TENANT_TUNABLES[name] as Def;
    const mine = own[def.field];
    return {
      name,
      summary: def.summary,
      value: mine === undefined ? null : def.show(mine as never),
      instance: def.show(instance[def.field] as never),
    };
  });
}

export function parseTunable(name: string, raw: string): { name: TunableName; stored: string } | string {
  if (!(name in TENANT_TUNABLES)) return `unknown setting; one of ${TUNABLE_NAMES.join(", ")}`;
  const def = TENANT_TUNABLES[name as TunableName] as Def;
  const parsed = def.parse(raw.trim());
  if ("error" in parsed) return parsed.error;
  return { name: name as TunableName, stored: def.show(parsed.value as never) };
}

export async function storeTunable(db: Pick<Db, "insert">, name: TunableName, stored: string): Promise<void> {
  await db
    .insert(tenantSetting)
    .values({ key: keyOf(name), value: stored })
    .onConflictDoUpdate({
      target: [tenantSetting.tenantId, tenantSetting.key],
      set: { value: stored, updatedAt: new Date() },
    });
  forgetTunables();
}

export async function clearTunable(db: Pick<Db, "delete">, name: TunableName): Promise<boolean> {
  const gone = await db
    .delete(tenantSetting)
    .where(eq(tenantSetting.key, keyOf(name)))
    .returning({ key: tenantSetting.key });
  forgetTunables();
  return gone.length > 0;
}
