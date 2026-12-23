import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  type DeviceWithStatus,
  enrolDevice,
  findDevice,
  hashSecret,
  revokeDevice,
  rotateDeviceSecret,
} from "../core/auth/devices.js";
import { newCode, readCode, showCode } from "../core/auth/pairing.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { demoCode, demoTruck, tenant, truck } from "../db/schema/index.js";
import { requireTenantId } from "../tenancy/context.js";
import { demoActorId, ensureDemoData } from "./data.js";
import { queueDemoRefresh, queueDemoReset } from "./jobs.js";

// A demo company's pairing code (docs/design/demo-company.md): typed into the
// tablet app like any other, but good for up to a year and any number of
// tablets, for people who try the app with nobody to help them.
//
// What keeps it harmless is the company. Only one made as a demo can have a
// code: that is said when the company is made, on the server's host, and
// triggers in the database refuse to change it, or a code for another company
// (migration 0099). It is looked for again on every use. Making and revoking a
// code are commands on the host; no API makes one.
//
// Each use takes the next of the demo's trucks and gives its tablet a new
// secret, so at most DEMO_TRUCKS tablets work at a time, the one paired longest
// ago gives way, and uses leave no pile of devices.
//
// Locks: the code's row, then the truck, the device's principal and row, and
// the demo_truck row last.

export const DEMO_CODE_DAYS = 365;
const CODE_LOCK = 0x6f6c6c64656d;

export type DemoCodeRow = typeof demoCode.$inferSelect;

export async function isDemoCompany(tx: Pick<Tx, "select">): Promise<boolean> {
  const [row] = await tx.select({ demo: tenant.demo }).from(tenant).where(eq(tenant.id, requireTenantId()));
  return row?.demo === true;
}

export async function demoTrucks(tx: Pick<Tx, "select">) {
  return tx
    .select({
      truckId: demoTruck.truckId,
      deviceId: demoTruck.deviceId,
      pairedAt: demoTruck.pairedAt,
      tripId: demoTruck.tripId,
      unitNumber: truck.unitNumber,
      archivedAt: truck.archivedAt,
    })
    .from(demoTruck)
    .innerJoin(truck, eq(truck.id, demoTruck.truckId))
    .orderBy(sql`${demoTruck.pairedAt} asc nulls first`, asc(truck.unitNumber));
}

const liveCode = (tx: Tx) => tx.select().from(demoCode).where(isNull(demoCode.revokedAt));
export const currentDemoCode = async (tx: Pick<Tx, "select">): Promise<DemoCodeRow | undefined> =>
  (await tx.select().from(demoCode).where(isNull(demoCode.revokedAt)))[0];

// The code stops working, and so does every tablet it paired.
export async function revokeDemoCode(tx: Tx, now = new Date()) {
  const [row] = await liveCode(tx).for("update");
  if (!row) return undefined;
  await tx.update(demoCode).set({ revokedAt: now }).where(eq(demoCode.id, row.id));
  let tabletsRevoked = 0;
  for (const { deviceId } of await demoTrucks(tx)) {
    if (deviceId && (await revokeDevice(tx, deviceId))?.changed) tabletsRevoked += 1;
  }
  return { code: row, tabletsRevoked };
}

// A new code, in place of the one there is. The company is known to be a demo.
export async function createDemoCode(tx: Tx, days: number, now = new Date()) {
  await lockForTenant(tx, CODE_LOCK);
  const replaced = await revokeDemoCode(tx, now);
  await ensureDemoData(tx, now);
  const code = newCode();
  const [row] = await tx
    .insert(demoCode)
    .values({
      codeHash: hashSecret(code),
      createdAt: now,
      expiresAt: new Date(now.getTime() + days * 86_400_000),
    })
    .returning();
  if (!row) throw new Error("the new demo code is missing");
  await queueDemoRefresh(tx, now);
  return { row, code: showCode(code), replaced };
}

export type DemoPaired = {
  codeId: string;
  madeBy: string;
  device: DeviceWithStatus;
  truck: { id: string; unitNumber: string };
  secret: string;
  credentialsDeleted: number;
};

// Pairs a tablet by a demo code, or undefined: it is wrong, revoked or expired,
// or this is no demo company.
export async function redeemDemoCode(
  tx: Tx,
  typed: string,
  now = new Date(),
): Promise<DemoPaired | undefined> {
  const code = readCode(typed);
  if (code === null || !(await isDemoCompany(tx))) return undefined;
  // One use at a time, so two never take the same truck.
  const [row] = await tx
    .select()
    .from(demoCode)
    .where(and(eq(demoCode.codeHash, hashSecret(code)), isNull(demoCode.revokedAt)))
    .for("update");
  if (!row || row.expiresAt <= now) return undefined;
  const slot = (await demoTrucks(tx)).find((s) => s.archivedAt === null);
  if (!slot) return undefined;
  const madeBy = await demoActorId(tx);
  const known = slot.deviceId ? await findDevice(tx, slot.deviceId) : undefined;
  const again =
    known?.principalStatus === "active" && known.truckId === slot.truckId
      ? await rotateDeviceSecret(tx, known.id)
      : undefined;
  const made =
    again?.kind === "rotated"
      ? again
      : {
          ...(await enrolDevice(tx, {
            truckId: slot.truckId,
            name: `Demo tablet ${slot.unitNumber}`,
            enrolledBy: madeBy,
          })),
          credentialsDeleted: 0,
        };
  await tx
    .update(demoTruck)
    .set({ deviceId: made.device.id, pairedAt: now })
    .where(eq(demoTruck.truckId, slot.truckId));
  await tx
    .update(demoCode)
    .set({ uses: sql`${demoCode.uses} + 1`, lastUsedAt: now })
    .where(eq(demoCode.id, row.id));
  await queueDemoReset(tx, slot.truckId);
  return {
    codeId: row.id,
    madeBy,
    device: made.device,
    truck: { id: slot.truckId, unitNumber: slot.unitNumber },
    secret: made.secret,
    credentialsDeleted: made.credentialsDeleted,
  };
}
