import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import bcrypt from "bcryptjs";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { AppDeps } from "../app.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { Tx } from "../db/client.js";
import {
  apikey as apikeyTable,
  deviceSessions,
  passkey as passkeyTable,
  session as sessionTable,
} from "../db/schema/index.js";
import {
  credentialForbiddenResponse,
  payloadTooLargeResponse,
  userCredentialForbiddenResponse,
} from "../http/problemResponses.js";
import {
  credentialsRejected,
  forbidden,
  notFound,
  Problem,
  tooManyRequests,
  unauthenticated,
} from "../http/problems.js";
import { canonicalUserId } from "../ids.js";
import { classifyRoute, declareRoute } from "../policy/credentials.js";
import { assertCanChangeUserCredentials, assertCanReadUser, assertCanWriteUser } from "../policy/users.js";
import { findActiveAccount } from "./account.js";
import { chargeFailure, deviceFailureKey, pruneExpiredFailures, resetFailures } from "./accountLimit.js";
import { lockHoldsOwnerRole } from "./ownerProtection.js";
import { waitForPasswordWork } from "./passwordWork.js";
import type { PrincipalEnv } from "./principal.js";
import { requireUser, sessionDeviceId } from "./principal.js";

// requireUser is mounted as ALL on the enrol path. Declared so boot accepts it.
declareRoute("ALL", "/v1/auth/device-sessions", "open");

const MAX_FAILURES_BEFORE_LOCK = 5;
const LOCK_MINUTES = 15;
const MAX_FAILURES_BEFORE_REVOKE = 20;

// What one revoke changed: devices newly revoked, and rows deleted.
export type RevokedCounts = { devices: number; sessions: number; apiKeys: number; passkeys: number };

// Revoke root and every device it minted, including grandchildren. Sessions,
// API keys, and passkeys those devices minted go with them. Callers already
// hold root FOR UPDATE. Rows are locked in id order, then children are read
// again so a child that committed before the lock is not missed.
export async function revokeDeviceTree(tx: Tx, rootId: string): Promise<RevokedCounts> {
  const seen = new Set<string>([rootId]);
  let frontier = [rootId];
  for (;;) {
    while (frontier.length > 0) {
      const children = await tx
        .select({ id: deviceSessions.id })
        .from(deviceSessions)
        .where(inArray(deviceSessions.mintedByDeviceSessionId, frontier));
      frontier = [];
      for (const child of children) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        frontier.push(child.id);
      }
    }
    const ids = [...seen].sort();
    for (const id of ids) {
      await tx
        .select({ id: deviceSessions.id })
        .from(deviceSessions)
        .where(eq(deviceSessions.id, id))
        .for("update");
    }
    frontier = [];
    const afterLock = await tx
      .select({ id: deviceSessions.id })
      .from(deviceSessions)
      .where(inArray(deviceSessions.mintedByDeviceSessionId, ids));
    for (const child of afterLock) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      frontier.push(child.id);
    }
    if (frontier.length === 0) break;
  }
  const ids = [...seen].sort();
  const devices = await tx
    .update(deviceSessions)
    .set({ revokedAt: new Date() })
    .where(and(inArray(deviceSessions.id, ids), isNull(deviceSessions.revokedAt)))
    .returning({ id: deviceSessions.id });
  const sessions = await tx
    .delete(sessionTable)
    .where(inArray(sessionTable.deviceSessionId, ids))
    .returning({ id: sessionTable.id });
  const apiKeys = await tx
    .delete(apikeyTable)
    .where(inArray(apikeyTable.mintedByDeviceSessionId, ids))
    .returning({ id: apikeyTable.id });
  const passkeys = await tx
    .delete(passkeyTable)
    .where(inArray(passkeyTable.mintedByDeviceSessionId, ids))
    .returning({ id: passkeyTable.id });
  return {
    devices: devices.length,
    sessions: sessions.length,
    apiKeys: apiKeys.length,
    passkeys: passkeys.length,
  };
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// Fixed cost paid on a not-found / wrong-secret unlock so that path takes as
// long as the "right secret, wrong PIN" path (which runs bcrypt.compare).
// Without this, response timing leaks whether the secret was correct.
const DUMMY_PIN_HASH = bcrypt.hashSync("device-session-dummy-pin", 10);

function secretMatches(secretHash: string, deviceSecret: string): boolean {
  const stored = Buffer.from(secretHash, "hex");
  const given = Buffer.from(sha256(deviceSecret), "hex");
  return stored.length === given.length && timingSafeEqual(stored, given);
}

const EnrolBody = z.object({
  deviceName: z.string().min(1).max(80),
  platform: z.enum(["android", "ios", "web"]),
  // Required even alongside a passkey. Unlock only takes a PIN for now.
  pin: z.string().regex(/^\d{4,8}$/),
  passkeyCredentialId: z.string().optional(),
});

export const enrolRoute = classifyRoute(
  "credential",
  createRoute({
    method: "post",
    path: "/v1/auth/device-sessions",
    tags: ["auth"],
    operationId: "auth.enrolDeviceSession",
    request: { body: { content: { "application/json": { schema: EnrolBody } } } },
    responses: {
      201: {
        description: "Enrolled",
        content: {
          "application/json": { schema: z.object({ deviceSessionId: z.string(), deviceSecret: z.string() }) },
        },
      },
      413: {
        description: "Request body exceeds 64 KiB",
        content: {
          "application/problem+json": {
            schema: z.object({
              type: z.literal("https://olliefms.org/problems/payload-too-large"),
              title: z.string(),
              status: z.literal(413),
              detail: z.string(),
            }),
          },
        },
      },
      403: credentialForbiddenResponse,
    },
  }),
  { kind: "authenticated" },
);

const UnlockBody = z.object({
  deviceSessionId: z.string().uuid(),
  deviceSecret: z.string().length(64),
  pin: z.string().regex(/^\d{4,8}$/),
});

export const unlockRoute = classifyRoute(
  "open",
  createRoute({
    method: "post",
    path: "/v1/auth/unlock",
    tags: ["auth"],
    operationId: "auth.unlock",
    request: { body: { content: { "application/json": { schema: UnlockBody } } } },
    responses: {
      200: {
        description: "Unlocked",
        content: { "application/json": { schema: z.object({ token: z.string(), scopedDown: z.boolean() }) } },
      },
      423: {
        description: "The device is PIN-locked",
        content: {
          "application/problem+json": {
            schema: z.object({
              type: z.literal("https://olliefms.org/problems/locked"),
              title: z.string(),
              status: z.literal(423),
              detail: z.string(),
            }),
          },
        },
      },
      429: { description: "Too many failed unlocks for this device" },
      413: {
        description: "Request body exceeds 64 KiB",
        content: {
          "application/problem+json": {
            schema: z.object({
              type: z.literal("https://olliefms.org/problems/payload-too-large"),
              title: z.string(),
              status: z.literal(413),
              detail: z.string(),
            }),
          },
        },
      },
    },
  }),
  { kind: "public" },
);

const CredentialItem = z.object({
  id: z.string(),
  kind: z.enum(["device_session", "passkey"]),
  name: z.string(),
  createdAt: z.date().nullable(),
  lastUsedAt: z.date().nullable(),
});

const listCredentialsRoute = classifyRoute(
  "open",
  createRoute({
    method: "get",
    path: "/v1/users/{id}/credentials",
    tags: ["auth"],
    operationId: "users.listCredentials",
    middleware: [requireUser()],
    request: { params: z.object({ id: z.string().uuid() }) },
    responses: {
      200: {
        description: "Credentials",
        content: { "application/json": { schema: z.object({ items: z.array(CredentialItem) }) } },
      },
    },
  }),
  { kind: "scoped", scopes: [SCOPE.usersRead], orOwnSession: true },
);

const deleteCredentialRoute = classifyRoute(
  "credential",
  createRoute({
    method: "delete",
    path: "/v1/users/{id}/credentials/{credId}",
    tags: ["auth"],
    operationId: "users.deleteCredential",
    middleware: [requireUser()],
    request: { params: z.object({ id: z.string().uuid(), credId: z.string().uuid() }) },
    responses: {
      204: { description: "Revoked" },
      403: userCredentialForbiddenResponse,
      413: payloadTooLargeResponse("1 MiB"),
    },
  }),
  { kind: "scoped", scopes: [SCOPE.usersWrite], orOwnSession: true },
);

// The optional enrol field is a passkey this user already owns. Anything else
// is rejected, so the column cannot store an arbitrary string.
async function ownedPasskeyId(
  tx: Tx,
  userId: string,
  credentialId: string | undefined,
): Promise<string | null> {
  if (!credentialId) return null;
  const [byCredential] = await tx
    .select({ id: passkeyTable.id })
    .from(passkeyTable)
    .where(and(eq(passkeyTable.userId, userId), eq(passkeyTable.credentialID, credentialId)))
    .limit(1);
  if (byCredential) return byCredential.id;
  if (!z.string().uuid().safeParse(credentialId).success) {
    throw new Problem(
      400,
      "validation",
      "Validation Failed",
      "passkeyCredentialId does not belong to this user",
    );
  }
  const [byId] = await tx
    .select({ id: passkeyTable.id })
    .from(passkeyTable)
    .where(and(eq(passkeyTable.userId, userId), eq(passkeyTable.id, credentialId)))
    .limit(1);
  if (!byId) {
    throw new Problem(
      400,
      "validation",
      "Validation Failed",
      "passkeyCredentialId does not belong to this user",
    );
  }
  return byId.id;
}

export function mountDeviceSessions(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.use("/v1/auth/device-sessions", requireUser());
  app.openapi(enrolRoute, async (c) => {
    const p = c.get("principal");
    if (p.kind !== "user") throw unauthenticated("A user session is required to enrol a device");
    // The credential guard already refuses a narrowed session. Should one get
    // here with nothing left, it must not enrol: NULL would be unrestricted.
    if (p.scopedDown && p.scopes.length === 0) {
      throw forbidden("Credential management requires a full user session");
    }
    const body = c.req.valid("json");
    const secret = randomBytes(32).toString("hex");
    const pinHash = await bcrypt.hash(body.pin, 10);
    const mintedBy = await sessionDeviceId(deps.db, p.sessionId);
    const [row] = await deps.db.transaction(async (tx) => {
      if (mintedBy) {
        const [parent] = await tx
          .select({ revokedAt: deviceSessions.revokedAt })
          .from(deviceSessions)
          .where(eq(deviceSessions.id, mintedBy))
          .for("update");
        if (!parent || parent.revokedAt)
          throw unauthenticated("Credential management requires a full user session");
      }
      const passkeyId = await ownedPasskeyId(tx, p.userId, body.passkeyCredentialId);
      return tx
        .insert(deviceSessions)
        .values({
          userId: p.userId,
          deviceName: body.deviceName,
          platform: body.platform,
          secretHash: sha256(secret),
          pinHash,
          passkeyId,
          scopes: p.scopedDown ? p.scopes : null,
          mintedByDeviceSessionId: mintedBy,
        })
        .returning({ id: deviceSessions.id });
    });
    if (!row) throw new Problem(500, "internal", "Internal Server Error", "Failed to create device session");
    return c.json({ deviceSessionId: row.id, deviceSecret: secret }, 201);
  });

  app.openapi(unlockRoute, async (c) => {
    const body = c.req.valid("json");
    const [row] = await deps.db
      .select()
      .from(deviceSessions)
      .where(and(eq(deviceSessions.id, body.deviceSessionId), isNull(deviceSessions.revokedAt)))
      .limit(1);
    if (!row || !secretMatches(row.secretHash, body.deviceSecret)) {
      await bcrypt.compare(body.pin, DUMMY_PIN_HASH);
      throw credentialsRejected("Unknown device session");
    }
    if (row.lockedUntil && row.lockedUntil > new Date()) {
      throw new Problem(423, "locked", "Locked", `Locked until ${row.lockedUntil.toISOString()}`);
    }
    if (!(await findActiveAccount(deps.db, row.userId))) throw credentialsRejected("Unknown device session");
    // Prune locks auth_failure rows. Holding the device row across that lock
    // can deadlock with another unlock, so the delete finishes first.
    await pruneExpiredFailures(deps.db);
    // Charge before the compare. A crash keeps the failure, and the rest of a
    // burst loses the admit check before anyone hashes. The session insert
    // takes this same device lock again. Revoke takes it before deleting sessions.
    const outcome = await deps.db.transaction(async (tx) => {
      const [ds] = await tx
        .select()
        .from(deviceSessions)
        .where(eq(deviceSessions.id, body.deviceSessionId))
        .for("update");
      if (!ds || ds.revokedAt || !secretMatches(ds.secretHash, body.deviceSecret)) {
        return { kind: "unknown" } as const;
      }
      if (ds.lockedUntil && ds.lockedUntil > new Date()) {
        return { kind: "locked", until: ds.lockedUntil } as const;
      }
      if (!(await findActiveAccount(tx, ds.userId))) return { kind: "inactive" } as const;
      if (ds.pinFailures >= MAX_FAILURES_BEFORE_REVOKE) {
        // The 20th failure already counted. Finish the revoke before any charge,
        // or a row still inside its wait answers 429 and leaves the device signed in.
        await revokeDeviceTree(tx, ds.id);
        return { kind: "revoked" } as const;
      }
      const key = deviceFailureKey(ds.id);
      const charge = await chargeFailure(tx, key, { prune: false });
      if (!charge.ok) return { kind: "backoff" } as const;
      const failures = ds.pinFailures + 1;
      const lock = failures % MAX_FAILURES_BEFORE_LOCK === 0 && failures < MAX_FAILURES_BEFORE_REVOKE;
      await tx
        .update(deviceSessions)
        .set({
          pinFailures: failures,
          ...(lock ? { lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) } : {}),
        })
        .where(eq(deviceSessions.id, ds.id));
      return {
        kind: "charged",
        failures,
        pinHash: ds.pinHash,
        userId: ds.userId,
        id: ds.id,
      } as const;
    });
    if (outcome.kind === "unknown" || outcome.kind === "inactive" || outcome.kind === "revoked") {
      throw credentialsRejected("Unknown device session");
    }
    if (outcome.kind === "locked") {
      throw new Problem(423, "locked", "Locked", `Locked until ${outcome.until.toISOString()}`);
    }
    if (outcome.kind === "backoff") throw tooManyRequests("Too many failed unlock attempts; try again later");
    await waitForPasswordWork();
    const pinOk = !!outcome.pinHash && (await bcrypt.compare(body.pin, outcome.pinHash));
    if (!pinOk) {
      if (outcome.failures >= MAX_FAILURES_BEFORE_REVOKE) {
        await deps.db.transaction(async (tx) => {
          const [ds] = await tx
            .select({ pinFailures: deviceSessions.pinFailures, revokedAt: deviceSessions.revokedAt })
            .from(deviceSessions)
            .where(eq(deviceSessions.id, outcome.id))
            .for("update");
          if (!ds || ds.revokedAt || ds.pinFailures < MAX_FAILURES_BEFORE_REVOKE) return;
          await revokeDeviceTree(tx, outcome.id);
        });
      }
      throw credentialsRejected("Incorrect PIN");
    }
    const unlocked = await deps.db.transaction(async (tx) => {
      const [ds] = await tx
        .select()
        .from(deviceSessions)
        .where(eq(deviceSessions.id, outcome.id))
        .for("update");
      if (!ds || ds.revokedAt || !secretMatches(ds.secretHash, body.deviceSecret)) {
        throw credentialsRejected("Unknown device session");
      }
      if (!(await findActiveAccount(tx, ds.userId))) throw credentialsRejected("Unknown device session");
      await tx
        .update(deviceSessions)
        .set({ pinFailures: 0, lockedUntil: null, lastUnlockAt: new Date() })
        .where(eq(deviceSessions.id, ds.id));
      await resetFailures(tx, deviceFailureKey(ds.id));
      const token = await deps.issueSession(ds.userId, ds.scopes, tx, ds.id);
      const [fresh] = await tx
        .select({ revokedAt: deviceSessions.revokedAt })
        .from(deviceSessions)
        .where(eq(deviceSessions.id, ds.id))
        .for("update");
      if (fresh?.revokedAt) throw credentialsRejected("Unknown device session");
      return { token, scopedDown: ds.scopes !== null };
    });
    return c.json({ token: unlocked.token, scopedDown: unlocked.scopedDown });
  });

  app.openapi(listCredentialsRoute, async (c) => {
    const p = c.get("principal");
    const userId = canonicalUserId(c.req.valid("param").id);
    assertCanReadUser(p, userId, c.get("scopePrefix"));
    const sessions = await deps.db.query.deviceSessions.findMany({
      where: and(eq(deviceSessions.userId, userId), isNull(deviceSessions.revokedAt)),
    });
    const keys = await deps.db.query.passkey.findMany({ where: eq(passkeyTable.userId, userId) });
    return c.json({
      items: [
        ...sessions.map((s) => ({
          id: s.id,
          kind: "device_session" as const,
          name: s.deviceName,
          createdAt: s.createdAt,
          lastUsedAt: s.lastUnlockAt,
        })),
        ...keys.map((k) => ({
          id: k.id,
          kind: "passkey" as const,
          name: k.name ?? "Passkey",
          createdAt: k.createdAt,
          lastUsedAt: null,
        })),
      ],
    });
  });

  app.openapi(deleteCredentialRoute, async (c) => {
    const p = c.get("principal");
    const { credId } = c.req.valid("param");
    const userId = canonicalUserId(c.req.valid("param").id);
    assertCanWriteUser(p, userId, c.get("scopePrefix"));
    const removed = await deps.db.transaction(
      async (tx) => {
        // The user row first, as every writer that locks both does.
        const owner = await lockHoldsOwnerRole(tx, userId);
        assertCanChangeUserCredentials(p, { userId, owner }, c.get("scopePrefix"));
        // Same first device lock as unlock. The cascade runs only after it.
        const [locked] = await tx
          .select({ id: deviceSessions.id })
          .from(deviceSessions)
          .where(and(eq(deviceSessions.id, credId), eq(deviceSessions.userId, userId)))
          .for("update");
        if (locked) {
          await revokeDeviceTree(tx, locked.id);
          return "device" as const;
        }
        const pk = await tx
          .delete(passkeyTable)
          .where(and(eq(passkeyTable.id, credId), eq(passkeyTable.userId, userId)))
          .returning({ id: passkeyTable.id });
        return pk.length ? ("passkey" as const) : ("missing" as const);
      },
      { isolationLevel: "read committed" },
    );
    if (removed === "missing") throw notFound("Credential not found");
    return c.body(null, 204);
  });
}
