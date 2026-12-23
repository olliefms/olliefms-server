import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { DEFAULT_TABLET_SETTINGS, TABLET_FEATURES, tabletScopes } from "../../src/core/auth/deviceScopes.js";
import { COMPANY_TABLET_KEY } from "../../src/core/auth/devices.js";
import type { Db } from "../../src/db/client.js";
import { setTenantSetting } from "../../src/db/schema/index.js";
import { uuidv7 } from "../../src/ids.js";

export const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

export const DEVICE_SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;
export const DEVICE_TOKEN_SHAPE = /^olldv_[A-Za-z0-9_-]{43}$/;

// What a tablet holds where its company chose nothing.
export const DEFAULT_DEVICE_SCOPES = tabletScopes(DEFAULT_TABLET_SETTINGS);

// The company lets its tablets do everything, for tests of a feature that is
// off until it is switched on.
export const switchTabletsOn = (db: Db) =>
  setTenantSetting(db, COMPANY_TABLET_KEY, Object.fromEntries(TABLET_FEATURES.map((f) => [f, true])));

type App = { request: (path: string, init?: RequestInit, env?: unknown) => Response | Promise<Response> };
// What enrolment needs: the app, and its database to hold the truck.
type Harness = { app: App; db: Db };

// A truck written straight to the database, for a device to belong to. Its
// creator is createdBy, or else the first principal there is.
export async function seedTruck(
  db: Db,
  options: { id?: string; createdBy?: string; archived?: boolean } = {},
) {
  const id = options.id ?? uuidv7();
  const creator = options.createdBy
    ? sql`${options.createdBy}::uuid`
    : sql`(select id from principal order by id limit 1)`;
  await db.execute(sql`
    insert into truck (id, unit_number, created_by, archived_at)
    values (${id}, ${`T-${id}`}, ${creator}, ${options.archived ? sql`now()` : null})`);
  return id;
}

export type Enrolled = {
  device: {
    id: string;
    truckId: string;
    name: string;
    status: string;
    scopes: string[];
    ownSettings: boolean;
    enrolledBy: string;
    createdAt: string;
    secretRotatedAt: string | null;
    lastUnlockAt: string | null;
    revokedAt: string | null;
  };
  secret: string;
};

// With no body, enrols "Cab tablet" for a new truck.
export async function enrolRequest(
  { app, db }: Harness,
  headers: Record<string, string>,
  body?: Record<string, unknown>,
) {
  body ??= { truckId: await seedTruck(db), name: "Cab tablet" };
  return app.request("/v1/devices", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function enrol(
  harness: Harness,
  headers: Record<string, string>,
  body?: Record<string, unknown>,
): Promise<Enrolled> {
  const res = await enrolRequest(harness, headers, body);
  if (res.status !== 201) throw new Error(`enrol failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as Enrolled;
}

// env: the request's socket, from(address) in test/helpers/app.ts.
export function unlockRequest(
  app: App,
  id: string,
  body: unknown,
  headers: Record<string, string> = {},
  env?: unknown,
) {
  return app.request(
    `/v1/devices/${id}/unlock`,
    {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    env,
  );
}

export async function unlock(app: App, id: string, secret: string) {
  const res = await unlockRequest(app, id, { secret });
  if (res.status !== 200) throw new Error(`unlock failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { token: string; expiresAt: string };
  return { ...body, headers: { authorization: `Bearer ${body.token}` } };
}

// A device written straight to the database. Its secret is known, so it unlocks
// like any other.
export async function seedDevice(db: Db, options: { truckId?: string; enrolledBy: string; name?: string }) {
  const id = uuidv7();
  const secret = randomBytes(32).toString("base64url");
  const name = options.name ?? "Seeded tablet";
  const truckId = options.truckId ?? (await seedTruck(db, { createdBy: options.enrolledBy }));
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      insert into principal (id, kind, issuer, subject, status, display_name)
      values (${id}, 'device', 'device', ${id}, 'active', ${name})`);
    await tx.execute(sql`
      insert into device (id, truck_id, name, secret_hash, enrolled_by)
      values (${id}, ${truckId}, ${name}, ${sha256Hex(secret)}, ${options.enrolledBy})`);
  });
  return { id, secret, truckId };
}

// A credential written straight to the database, with the expiry a test needs.
export async function seedCredential(db: Db, deviceId: string, expiresAt: Date) {
  const token = `olldv_${randomBytes(32).toString("base64url")}`;
  await db.execute(sql`
    insert into device_credential (id, device_id, token_hash, expires_at)
    values (${uuidv7()}, ${deviceId}, ${sha256Hex(token)}, ${expiresAt.toISOString()}::timestamptz)`);
  return { token, headers: { authorization: `Bearer ${token}` } };
}
