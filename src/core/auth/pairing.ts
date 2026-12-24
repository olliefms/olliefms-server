import { randomBytes } from "node:crypto";
import { and, eq, isNotNull, lt } from "drizzle-orm";
import type { Db, Tx } from "../../db/client.js";
import { devicePairing, principal, truck } from "../../db/schema/index.js";
import { assetUnavailable } from "../../http/problems.js";
import { UUID_RE } from "../../ids.js";
import { type DeviceWithStatus, enrolDevice, findDevice, hashSecret, rotateDeviceSecret } from "./devices.js";

// One-time codes that pair a tablet to a truck. The office makes a code and
// shows it; the tablet redeems it for its device secret, so nobody copies the
// secret. A code either makes a new device for a truck or gives one that exists
// a new secret (a tablet that was reset or replaced).
//
// A code is short enough to type: 10 characters of 32, 50 random bits. What
// keeps it from being guessed is that it lives PAIRING_MINUTES, works once, is
// one per truck at a time, and is tried at most ten times a minute from one
// network (the pair class, src/core/http/limiter.ts). Only its hash is stored,
// and that is cleared once it is used or cancelled.
//
// Locks, after the owner lock and the maker's rows: the truck (which enrolment
// share locks), then the code's row, then the device's principal and row.

export const PAIRING_MINUTES = 15;
const KEEP_DAYS = 90;
// Crockford's base 32: no I, L, O or U.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LENGTH = 10;

export type PairingRecord = typeof devicePairing.$inferSelect;
export type PairingStatus = "waiting" | "used" | "cancelled" | "expired";

// 256 is a multiple of 32, so every character is as likely as another.
export const newCode = () => Array.from(randomBytes(LENGTH), (b) => ALPHABET[b & 31]).join("");
export const showCode = (code: string) => `${code.slice(0, 5)}-${code.slice(5)}`;

// What the tablet app opens. Its server is where the app then sends everything.
export const pairingLink = (server: string, code: string) =>
  `olliefms-cab://pair?server=${encodeURIComponent(server)}&code=${code}`;

// A code as typed: any case, spaces and hyphens anywhere, and the letters
// people read into digits. Null for what cannot be a code.
export function readCode(typed: string): string | null {
  const code = typed.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return code.length === LENGTH && [...code].every((ch) => ALPHABET.includes(ch)) ? code : null;
}

export function pairingStatus(row: PairingRecord, now = new Date()): PairingStatus {
  if (row.usedAt) return "used";
  if (row.cancelledAt && row.cancelledAt < row.expiresAt) return "cancelled";
  return row.expiresAt <= now ? "expired" : "waiting";
}

export async function findPairing(db: Pick<Db, "select">, id: string): Promise<PairingRecord | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const [row] = await db.select().from(devicePairing).where(eq(devicePairing.id, id.toLowerCase()));
  return row;
}

// A new code for a truck, which cancels the one waiting for that truck. The
// truck must exist and not be archived (409 asset-unavailable).
export async function createPairing(
  tx: Tx,
  input: { truckId: string; name: string; deviceId: string | null; createdBy: string },
  now = new Date(),
): Promise<{ pairing: PairingRecord; code: string }> {
  const [owner] = await tx
    .select({ archivedAt: truck.archivedAt })
    .from(truck)
    .where(eq(truck.id, input.truckId))
    .for("no key update");
  if (!owner) throw assetUnavailable(`No truck has the id ${input.truckId}`);
  if (owner.archivedAt !== null) throw assetUnavailable("The truck is archived; restore it first");
  await tx
    .update(devicePairing)
    .set({ codeHash: null, cancelledAt: now })
    .where(and(eq(devicePairing.truckId, input.truckId), isNotNull(devicePairing.codeHash)));
  await tx
    .delete(devicePairing)
    .where(
      and(
        eq(devicePairing.truckId, input.truckId),
        lt(devicePairing.createdAt, new Date(now.getTime() - KEEP_DAYS * 86_400_000)),
      ),
    );
  const code = newCode();
  const [pairing] = await tx
    .insert(devicePairing)
    .values({
      ...input,
      codeHash: hashSecret(code),
      createdAt: now,
      expiresAt: new Date(now.getTime() + PAIRING_MINUTES * 60_000),
    })
    .returning();
  if (!pairing) throw new Error("the new pairing code is missing");
  return { pairing, code };
}

// A waiting code stops working. One already used, cancelled or expired is left
// as it is.
export async function cancelPairing(
  tx: Tx,
  id: string,
  now = new Date(),
): Promise<{ pairing: PairingRecord; changed: boolean } | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const [row] = await tx
    .select()
    .from(devicePairing)
    .where(eq(devicePairing.id, id.toLowerCase()))
    .for("no key update");
  if (!row) return undefined;
  if (row.codeHash === null || row.expiresAt <= now) return { pairing: row, changed: false };
  const [pairing] = await tx
    .update(devicePairing)
    .set({ codeHash: null, cancelledAt: now })
    .where(eq(devicePairing.id, row.id))
    .returning();
  if (!pairing) throw new Error("the pairing code is missing");
  return { pairing, changed: true };
}

export type Redeemed =
  | {
      kind: "paired";
      pairing: PairingRecord;
      device: DeviceWithStatus;
      truck: { id: string; unitNumber: string };
      secret: string;
      credentialsDeleted: number;
    }
  // The code was good, but whoever made it may no longer pair a tablet, its
  // truck is archived, or the device it was for is revoked or disabled. The code is spent.
  | { kind: "spent"; pairing: PairingRecord };

// Redeems a code, once. Undefined for one that is wrong, used, cancelled or
// expired. makerMay says whether the person who made it may still pair a
// tablet, judged first, in this transaction.
export async function redeemPairing(
  tx: Tx,
  typed: string,
  makerMay: (tx: Tx, principalId: string) => Promise<boolean>,
  now = new Date(),
): Promise<Redeemed | undefined> {
  const code = readCode(typed);
  if (code === null) return undefined;
  const codeHash = hashSecret(code);
  const [seen] = await tx.select().from(devicePairing).where(eq(devicePairing.codeHash, codeHash));
  if (!seen || seen.expiresAt <= now) return undefined;
  const allowed = await makerMay(tx, seen.createdBy);
  const [owner] = await tx
    .select({ id: truck.id, unitNumber: truck.unitNumber, archivedAt: truck.archivedAt })
    .from(truck)
    .where(eq(truck.id, seen.truckId))
    .for("share");
  // Again under its lock: another tablet may have used it, or the office
  // cancelled it.
  const [row] = await tx
    .select()
    .from(devicePairing)
    .where(and(eq(devicePairing.id, seen.id), eq(devicePairing.codeHash, codeHash)))
    .for("no key update");
  if (!owner || !row) return undefined;
  const spend = async (set: Partial<typeof devicePairing.$inferInsert>) => {
    const [pairing] = await tx
      .update(devicePairing)
      .set({ codeHash: null, ...set })
      .where(eq(devicePairing.id, row.id))
      .returning();
    if (!pairing) throw new Error("the pairing code is missing");
    return pairing;
  };
  const { archivedAt, ...shownTruck } = owner;
  if (!allowed || archivedAt !== null) return { kind: "spent", pairing: await spend({ cancelledAt: now }) };
  if (row.deviceId !== null) {
    const known = await findDevice(tx, row.deviceId);
    const rotated =
      known?.principalStatus === "active" && known.truckId === row.truckId
        ? await rotateDeviceSecret(tx, row.deviceId)
        : undefined;
    if (rotated?.kind !== "rotated") return { kind: "spent", pairing: await spend({ cancelledAt: now }) };
    return {
      ...rotated,
      kind: "paired",
      pairing: await spend({ usedAt: now }),
      truck: shownTruck,
    };
  }
  const made = await enrolDevice(tx, { truckId: row.truckId, name: row.name, enrolledBy: row.createdBy });
  return {
    ...made,
    kind: "paired",
    pairing: await spend({ usedAt: now, deviceId: made.device.id }),
    truck: shownTruck,
    credentialsDeleted: 0,
  };
}

// Whether a principal is active, share locked until commit: what makes its
// codes good where no built-in account says more.
export async function principalActive(tx: Tx, id: string): Promise<boolean> {
  const [row] = await tx
    .select({ status: principal.status })
    .from(principal)
    .where(eq(principal.id, id))
    .for("share");
  return row?.status === "active";
}
