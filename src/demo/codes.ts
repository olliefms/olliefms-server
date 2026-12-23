import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { type DeviceWithStatus, enrolDevice, hashSecret, revokeDevice } from "../core/auth/devices.js";
import { newCode, readCode, showCode } from "../core/auth/pairing.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { demoCode, demoTruck, device, tenant, truck } from "../db/schema/index.js";
import { lockFleet } from "../fleet/common.js";
import { limitRecent } from "../http/recentLimit.js";
import { requireTenantId } from "../tenancy/context.js";
import { demoActorId, freshTrip, newDemoTruck } from "./data.js";
import { queueDemoRefresh } from "./jobs.js";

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
// Each use makes a truck with its own crew, places and trip (src/demo/data.ts)
// and a device for it. At most DEMO_TRUCKS tablets work at a time: the one paired
// longest ago gives way, and the refresh job puts its records away.
//
// Locks: the code's row, then the fleet's, then the devices.

// How many tablets a demo code keeps working at a time.
export const DEMO_TRUCKS = 5;
// Uses make records, so a holder of the code can't have them made without end.
export const DEMO_USES_PER_HOUR = 60;
export const DEMO_USES_PER_DAY = 200;
// Positions one of its tablets may store in an hour: driving sends far fewer.
export const DEMO_POSITIONS_PER_HOUR = 1000;
export const DEMO_CODE_DAYS = 365;
const CODE_LOCK = 0x6f6c6c64656d;

export type DemoCodeRow = typeof demoCode.$inferSelect;

export async function isDemoCompany(tx: Pick<Tx, "select">): Promise<boolean> {
  const [row] = await tx.select({ demo: tenant.demo }).from(tenant).where(eq(tenant.id, requireTenantId()));
  return row?.demo === true;
}

// The trucks whose tablets work, the one paired longest ago first.
export async function demoTrucks(tx: Pick<Tx, "select">) {
  return tx
    .select({
      truckId: demoTruck.truckId,
      deviceId: demoTruck.deviceId,
      pairedAt: demoTruck.pairedAt,
      unitNumber: truck.unitNumber,
    })
    .from(demoTruck)
    .innerJoin(truck, eq(truck.id, demoTruck.truckId))
    .where(isNull(demoTruck.retiredAt))
    .orderBy(asc(demoTruck.pairedAt), asc(demoTruck.truckId));
}

const liveCode = (tx: Tx) => tx.select().from(demoCode).where(isNull(demoCode.revokedAt));
export const currentDemoCode = async (tx: Pick<Tx, "select">): Promise<DemoCodeRow | undefined> =>
  (await tx.select().from(demoCode).where(isNull(demoCode.revokedAt)))[0];

// A visitor's tablet stops; the refresh job clears up after them.
async function retire(tx: Tx, slot: { truckId: string; deviceId: string }, now: Date): Promise<boolean> {
  const revoked = await revokeDevice(tx, slot.deviceId);
  await tx.update(demoTruck).set({ retiredAt: now }).where(eq(demoTruck.truckId, slot.truckId));
  return revoked?.changed === true;
}

// The code stops working, and so does every tablet it paired. With onlyExpired,
// a code that still has time left is left alone.
export async function revokeDemoCode(tx: Tx, now = new Date(), onlyExpired = false) {
  const [row] = await liveCode(tx).for("update");
  if (!row || (onlyExpired && row.expiresAt > now)) return undefined;
  await tx.update(demoCode).set({ revokedAt: now }).where(eq(demoCode.id, row.id));
  await lockFleet(tx);
  let tabletsRevoked = 0;
  for (const slot of await demoTrucks(tx)) if (await retire(tx, slot, now)) tabletsRevoked += 1;
  return { code: row, tabletsRevoked };
}

// A new code, in place of the one there is. The company is known to be a demo.
export async function createDemoCode(tx: Tx, days: number, now = new Date()) {
  await lockForTenant(tx, CODE_LOCK);
  const replaced = await revokeDemoCode(tx, now);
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
  // One use at a time, so the count of tablets holds.
  const [row] = await tx
    .select()
    .from(demoCode)
    .where(and(eq(demoCode.codeHash, hashSecret(code)), isNull(demoCode.revokedAt)))
    .for("update");
  if (!row || row.expiresAt <= now) return undefined;
  // By this code: a new one works at once when somebody used the old one up.
  for (const [max, seconds] of [
    [DEMO_USES_PER_HOUR, 3600],
    [DEMO_USES_PER_DAY, 86_400],
  ] as const) {
    await limitRecent(tx, {
      key: `demo_pair:${requireTenantId()}`,
      what: "tablets paired to the demo",
      max,
      seconds,
      made: sql`select ${device.createdAt} as at from ${device}
        where ${device.createdAt} >= ${row.createdAt.toISOString()}::timestamptz`,
    });
  }
  await lockFleet(tx);
  const live = await demoTrucks(tx);
  for (const slot of live.slice(0, Math.max(0, live.length - DEMO_TRUCKS + 1))) await retire(tx, slot, now);
  const madeBy = await demoActorId(tx);
  const { unitNumber, ...slot } = await newDemoTruck(tx);
  const made = await enrolDevice(tx, {
    truckId: slot.truckId,
    name: `Demo tablet ${unitNumber}`,
    enrolledBy: madeBy,
  });
  await tx.insert(demoTruck).values({ ...slot, deviceId: made.device.id, pairedAt: now });
  await freshTrip(tx, slot.truckId, now);
  await tx
    .update(demoCode)
    .set({ uses: sql`${demoCode.uses} + 1`, lastUsedAt: now })
    .where(eq(demoCode.id, row.id));
  return {
    codeId: row.id,
    madeBy,
    device: made.device,
    truck: { id: slot.truckId, unitNumber },
    secret: made.secret,
  };
}
