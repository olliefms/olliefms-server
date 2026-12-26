import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gt, isNull, lte, type SQL, sql } from "drizzle-orm";
import type { Db, Tx } from "../../db/client.js";
import {
  device,
  deviceCredential,
  deviceHealth,
  type PrincipalStatus,
  principal,
  tenantSetting,
  truck,
  truckTablet,
} from "../../db/schema/index.js";
import { FEATURES_KEY, featuresOffFrom } from "../../features/catalog.js";
import { countOf, type Listed, type Paging } from "../../http/pagination.js";
import { assetUnavailable } from "../../http/problems.js";
import { UUID_RE, uuidv7 } from "../../ids.js";
import {
  type OwnTabletSettings,
  ownTabletSettings,
  scopesOfTablet,
  type TabletSettings,
  tabletSettings,
} from "./deviceScopes.js";
import { setStatus } from "./directory.js";
import { DEVICE_ISSUER } from "./provisioning.js";
import type { Scope } from "./scopes.js";

// Truck-bound device credentials. A device is enrolled for a truck by an
// administrator and given a secret, shown once. The device exchanges the secret
// for a short olldv_ bearer (unlock). Only SHA-256 hashes of the secret and of
// each bearer are stored, and a bearer is looked up on every request, so a
// revoke, a rotation or a principal disable is seen on the next one. So is what
// the company lets its tablets do (src/core/auth/deviceScopes.ts): a device's
// scopes are worked out from it each time, and stored nowhere.
//
// Locks, in the order every writer takes them: the device's principal row,
// then its device row. Enrolment first holds its truck's row FOR SHARE, so an
// archive (which takes it FOR UPDATE and then looks for unrevoked devices)
// waits for an enrolment in flight, and an enrolment that comes second sees the
// truck archived. Unlock holds the principal row FOR SHARE, so a disable or
// revoke waits for an unlock in flight, and an unlock that comes second sees it.

export const DEVICE_TOKEN_PREFIX = "olldv_";
const RANDOM_BYTES = 32;
// A bearer this long is not one this server issued; it is not looked up.
const MAX_TOKEN_LENGTH = 256;

export type DeviceRecord = typeof device.$inferSelect;
// A device with its principal's status, which is what the device's status shows,
// and what its truck's tablets may do now.
export type DeviceWithStatus = DeviceRecord & {
  principalStatus: PrincipalStatus;
  // The truck's own choices, where it differs from the company's.
  ownSettings: OwnTabletSettings;
  scopes: Scope[];
  // When it last called the server, to within the minutes noteSeen allows.
  lastSeenAt: Date | null;
  health: DeviceHealth | null;
};
// A tablet's last word on itself.
export type DeviceHealth = Omit<typeof deviceHealth.$inferSelect, "deviceId">;

export const newDeviceSecret = () => randomBytes(RANDOM_BYTES).toString("base64url");
export const newDeviceToken = () =>
  `${DEVICE_TOKEN_PREFIX}${randomBytes(RANDOM_BYTES).toString("base64url")}`;
// For a secret and for a bearer: both are 256 random bits, so a plain hash is enough.
export const hashSecret = (value: string) => createHash("sha256").update(value).digest("hex");

// What an unknown device is compared with: no secret hashes to it.
const NO_DEVICE = hashSecret(newDeviceSecret());

// One constant-time comparison on every path, an unknown device included, so a
// wrong id costs what a wrong secret does. storedHash is undefined for an
// unknown device.
export function secretMatches(storedHash: string | undefined, given: string): boolean {
  const expected = Buffer.from(storedHash ?? NO_DEVICE, "hex");
  const actual = Buffer.from(hashSecret(given), "hex");
  const equal =
    expected.length === actual.length ? timingSafeEqual(expected, actual) : !timingSafeEqual(actual, actual);
  return storedHash !== undefined && equal;
}

// The principal row that belongs to a device row, and nothing else.
const principalOfDevice = and(
  eq(principal.id, device.id),
  eq(principal.kind, "device"),
  eq(principal.issuer, DEVICE_ISSUER),
  eq(principal.subject, sql`${device.id}::text`),
) as SQL;

// The key of the company's own choices in tenant_setting.
export const COMPANY_TABLET_KEY = "truckTablets";

// The company's and the truck's choices, read with the device they are for.
const CHOICES = {
  company: sql<unknown>`(select ${tenantSetting.value} from ${tenantSetting}
    where ${tenantSetting.tenantId} = "device"."tenant_id" and ${tenantSetting.key} = ${COMPANY_TABLET_KEY})`,
  features: sql<unknown>`(select ${tenantSetting.value} from ${tenantSetting}
    where ${tenantSetting.tenantId} = "device"."tenant_id" and ${tenantSetting.key} = ${FEATURES_KEY})`,
  own: sql<unknown>`(select ${truckTablet.settings} from ${truckTablet}
    where ${truckTablet.truckId} = ${device.truckId})`,
};

// A subselect, since a lock on the device row allows no outer join.
const HEALTH = sql<Record<string, unknown> | null>`(select to_jsonb(h) from ${deviceHealth} h
  where h.device_id = ${device.id})`;

const WITH_STATUS = {
  device,
  principalStatus: principal.status,
  lastSeenAt: principal.lastSeenAt,
  health: HEALTH,
  ...CHOICES,
};

const healthOf = (h: Record<string, unknown> | null): DeviceHealth | null =>
  h && {
    batteryPercent: h.battery_percent as number | null,
    onPower: h.on_power as boolean | null,
    appVersion: h.app_version as string,
    osVersion: h.os_version as string | null,
    unsent: h.unsent as number | null,
    reportedAt: new Date(h.reported_at as string),
  };

const flatten = (row: {
  device: DeviceRecord;
  principalStatus: PrincipalStatus;
  lastSeenAt: Date | null;
  health: Record<string, unknown> | null;
  company: unknown;
  features: unknown;
  own: unknown;
}): DeviceWithStatus => ({
  ...row.device,
  principalStatus: row.principalStatus,
  lastSeenAt: row.lastSeenAt,
  health: healthOf(row.health),
  ownSettings: ownTabletSettings(row.own),
  scopes: scopesOfTablet(featuresOffFrom(row.features), row.company, row.own),
});

export async function findDevice(store: Db | Tx, id: string): Promise<DeviceWithStatus | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const [row] = await store
    .select(WITH_STATUS)
    .from(device)
    .innerJoin(principal, principalOfDevice)
    .where(eq(device.id, id.toLowerCase()))
    .limit(1);
  return row && flatten(row);
}

// Replaces what the tablet last said of itself.
export async function reportHealth(db: Db, deviceId: string, said: Omit<DeviceHealth, "reportedAt">) {
  const set = { ...said, reportedAt: new Date() };
  await db
    .insert(deviceHealth)
    .values({ deviceId, ...set })
    .onConflictDoUpdate({ target: deviceHealth.deviceId, set });
}

// Ordered by id. after is the last id of the previous page.
const ofTruck = (truckId: string | undefined) => (truckId ? eq(device.truckId, truckId) : undefined);

export async function listDevices(
  store: Db | Tx,
  filter: { truckId?: string | undefined },
): Promise<DeviceWithStatus[]> {
  const rows = await store
    .select(WITH_STATUS)
    .from(device)
    .innerJoin(principal, principalOfDevice)
    .where(ofTruck(filter.truckId))
    .orderBy(asc(device.id));
  return rows.map(flatten);
}

export async function pageDevices(
  store: Db | Tx,
  q: Paging & { truckId?: string | undefined; after?: string | undefined },
): Promise<Listed<DeviceWithStatus>> {
  const filters = ofTruck(q.truckId);
  const rows = await store
    .select(WITH_STATUS)
    .from(device)
    .innerJoin(principal, principalOfDevice)
    .where(and(filters, q.after ? gt(device.id, q.after) : undefined))
    .orderBy(asc(device.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: rows.map(flatten), total: await countOf(store, q, device, filters) };
}

// A device just written, as findDevice shows it, in the same transaction.
async function written(tx: Tx, id: string): Promise<DeviceWithStatus> {
  const row = await findDevice(tx, id);
  if (!row) throw new Error("the device is missing");
  return row;
}

// Enrols a device and creates its principal, in the caller's transaction.
// The caller has checked the enroller covers TRUCK_DEVICE_SCOPES. The truck must exist and not be archived (409
// asset-unavailable); one out of service may still get a device. The secret is
// returned once and never stored.
export async function enrolDevice(
  tx: Tx,
  input: { truckId: string; name: string; enrolledBy: string },
): Promise<{ device: DeviceWithStatus; secret: string }> {
  const [owner] = await tx
    .select({ archivedAt: truck.archivedAt })
    .from(truck)
    .where(eq(truck.id, input.truckId))
    .for("share");
  if (!owner) throw assetUnavailable(`No truck has the id ${input.truckId}`);
  if (owner.archivedAt !== null) throw assetUnavailable("The truck is archived; restore it first");
  const id = uuidv7();
  const secret = newDeviceSecret();
  await tx.insert(principal).values({
    id,
    kind: "device",
    issuer: DEVICE_ISSUER,
    subject: id,
    status: "active",
    displayName: input.name,
  });
  await tx.insert(device).values({
    id,
    truckId: input.truckId,
    name: input.name,
    secretHash: hashSecret(secret),
    enrolledBy: input.enrolledBy,
  });
  return { device: await written(tx, id), secret };
}

// The device and its principal, locked in that order (principal first) until
// commit. Undefined for an id that is not a device's.
export async function lockDevice(tx: Tx, id: string) {
  if (!UUID_RE.test(id)) return undefined;
  const key = id.toLowerCase();
  const [owner] = await tx.select().from(principal).where(eq(principal.id, key)).for("no key update");
  const [row] = await tx.select().from(device).where(eq(device.id, key)).for("no key update");
  if (
    !owner ||
    !row ||
    owner.kind !== "device" ||
    owner.issuer !== DEVICE_ISSUER ||
    owner.subject !== row.id
  ) {
    return undefined;
  }
  return { device: row, principal: owner };
}

// Every bearer the device holds stops resolving. The count is for the audit record.
export async function deleteDeviceCredentials(tx: Tx, deviceId: string): Promise<number> {
  const deleted = await tx
    .delete(deviceCredential)
    .where(eq(deviceCredential.deviceId, deviceId))
    .returning({ id: deviceCredential.id });
  return deleted.length;
}

export type Revoked = { device: DeviceWithStatus; changed: boolean; credentialsDeleted: number };

// Revoked is terminal: revoked_at is set once, every credential deleted, and
// the principal disabled, in the caller's transaction. Revoking a revoked
// device changes nothing but deletes any credential again.
export async function revokeDevice(tx: Tx, id: string): Promise<Revoked | undefined> {
  const locked = await lockDevice(tx, id);
  if (!locked) return undefined;
  const { id: deviceId, revokedAt } = locked.device;
  if (revokedAt === null) {
    await tx.update(device).set({ revokedAt: new Date() }).where(eq(device.id, deviceId));
  }
  const credentialsDeleted = await deleteDeviceCredentials(tx, deviceId);
  if (locked.principal.status !== "disabled") await setStatus(tx, deviceId, "disabled");
  return { device: await written(tx, deviceId), changed: revokedAt === null, credentialsDeleted };
}

export type Rotated =
  | { kind: "rotated"; device: DeviceWithStatus; secret: string; credentialsDeleted: number }
  | { kind: "revoked"; device: DeviceWithStatus };

// A new secret, shown once. The old one stops unlocking and every credential
// is deleted. A revoked device is refused.
export async function rotateDeviceSecret(tx: Tx, id: string): Promise<Rotated | undefined> {
  const locked = await lockDevice(tx, id);
  if (!locked) return undefined;
  const deviceId = locked.device.id;
  if (locked.device.revokedAt !== null) return { kind: "revoked", device: await written(tx, deviceId) };
  const secret = newDeviceSecret();
  await tx
    .update(device)
    .set({ secretHash: hashSecret(secret), secretRotatedAt: new Date() })
    .where(eq(device.id, deviceId));
  const credentialsDeleted = await deleteDeviceCredentials(tx, deviceId);
  return { kind: "rotated", device: await written(tx, deviceId), secret, credentialsDeleted };
}

// Exchanges the secret for a new bearer. Null for an unknown device, a wrong
// secret, a revoked device and a principal that is not active alike. No
// failure is counted: the secret is 256 random bits.
export async function unlockDevice(
  db: Db,
  id: string,
  secret: string,
  minutes: number,
): Promise<{ token: string; expiresAt: Date } | null> {
  const key = UUID_RE.test(id) ? id.toLowerCase() : null;
  const [known] =
    key === null
      ? []
      : await db.select({ secretHash: device.secretHash }).from(device).where(eq(device.id, key)).limit(1);
  if (!secretMatches(known?.secretHash, secret) || key === null) return null;
  return db.transaction(
    async (tx) => {
      const [owner] = await tx.select().from(principal).where(eq(principal.id, key)).for("share");
      const [row] = await tx.select().from(device).where(eq(device.id, key)).for("no key update");
      if (!owner || !row) return null;
      if (owner.kind !== "device" || owner.issuer !== DEVICE_ISSUER || owner.subject !== row.id) return null;
      if (row.revokedAt !== null || owner.status !== "active") return null;
      // Rotated since the first read.
      if (!secretMatches(row.secretHash, secret)) return null;
      const now = new Date();
      await tx
        .delete(deviceCredential)
        .where(and(eq(deviceCredential.deviceId, row.id), lte(deviceCredential.expiresAt, now)));
      const token = newDeviceToken();
      const expiresAt = new Date(now.getTime() + minutes * 60_000);
      await tx.insert(deviceCredential).values({ deviceId: row.id, tokenHash: hashSecret(token), expiresAt });
      await tx.update(device).set({ lastUnlockAt: now }).where(eq(device.id, row.id));
      return { token, expiresAt };
    },
    { isolationLevel: "read committed" },
  );
}

export type ResolvedDevice = {
  credentialId: string;
  expiresAt: Date;
  deviceId: string;
  truckId: string;
  displayName: string;
  // The principal's, for noteSeen.
  lastSeenAt: Date | null;
  // What the truck's tablets may do now, and the scopes that gives.
  tablet: TabletSettings;
  scopes: Scope[];
};

const live = (now: Date) =>
  and(gt(deviceCredential.expiresAt, now), isNull(device.revokedAt), eq(principal.status, "active"));

// The device a bearer belongs to, or undefined: the bearer is unknown or
// expired, the device revoked, or its principal not active. The bearer is
// hashed before any lookup.
export async function resolveDeviceToken(db: Db, token: string, now = new Date()) {
  if (!token.startsWith(DEVICE_TOKEN_PREFIX) || token.length > MAX_TOKEN_LENGTH) return undefined;
  const tokenHash = hashSecret(token);
  const [row] = await db
    .select({
      credentialId: deviceCredential.id,
      expiresAt: deviceCredential.expiresAt,
      deviceId: device.id,
      truckId: device.truckId,
      displayName: principal.displayName,
      lastSeenAt: principal.lastSeenAt,
      ...CHOICES,
    })
    .from(deviceCredential)
    .innerJoin(device, eq(device.id, deviceCredential.deviceId))
    .innerJoin(principal, principalOfDevice)
    .where(and(eq(deviceCredential.tokenHash, tokenHash), live(now)))
    .limit(1);
  if (!row) return undefined;
  const { company, features, own, ...found } = row;
  const off = featuresOffFrom(features);
  return {
    ...found,
    tablet: tabletSettings(off, company, own),
    scopes: scopesOfTablet(off, company, own),
  } satisfies ResolvedDevice;
}

// For an open stream's heartbeat: the same credential still resolves, and the
// device still holds every scope the stream opened with. The company may have
// switched a feature off since.
export async function deviceCredentialLive(
  db: Db,
  credential: { credentialId: string; deviceId: string; expiresAt: Date; scopes: readonly Scope[] },
  now = new Date(),
): Promise<boolean> {
  if (now.getTime() >= credential.expiresAt.getTime()) return false;
  const [row] = await db
    .select(CHOICES)
    .from(deviceCredential)
    .innerJoin(device, eq(device.id, deviceCredential.deviceId))
    .innerJoin(principal, principalOfDevice)
    .where(
      and(
        eq(deviceCredential.id, credential.credentialId),
        eq(deviceCredential.deviceId, credential.deviceId),
        live(now),
      ),
    )
    .limit(1);
  if (!row) return false;
  const held = new Set(scopesOfTablet(featuresOffFrom(row.features), row.company, row.own));
  return credential.scopes.every((scope) => held.has(scope));
}
