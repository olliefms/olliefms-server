import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import bcrypt from "bcryptjs";
import { and, eq, isNull } from "drizzle-orm";
import type { AppDeps } from "../app.js";
import type { Db } from "../db/client.js";
import {
  deviceSessions,
  passkey as passkeyTable,
  session as sessionTable,
  user as userTable,
} from "../db/schema/index.js";
import { notFound, Problem, tooManyRequests, unauthorized } from "../http/problems.js";
import { assertCanReadUser, assertCanWriteUser } from "../policy/users.js";
import { guardOf } from "./inFlight.js";
import type { PrincipalEnv } from "./principal.js";
import { requireUser } from "./principal.js";
import type { Role } from "./roles.js";
import { throttleFailures } from "./signIn.js";

const MAX_FAILURES_BEFORE_LOCK = 5;
const LOCK_MINUTES = 15;
const MAX_FAILURES_BEFORE_REVOKE = 20;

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

// Unlock tags its new session and then re-reads revoked_at. Revoke writes
// revoked_at and deletes that device's sessions in one transaction. Whichever
// commits second, no session outlives the revocation.
function endSessionsOf(db: Db, deviceSessionId: string) {
  return db.delete(sessionTable).where(eq(sessionTable.deviceSessionId, deviceSessionId));
}

const EnrolBody = z.object({
  deviceName: z.string().min(1).max(80),
  platform: z.enum(["android", "ios", "web"]),
  // Required even alongside a passkey. Unlock only takes a PIN for now.
  pin: z.string().regex(/^\d{4,8}$/),
  passkeyCredentialId: z.string().optional(),
});

export const enrolRoute = createRoute({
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
  },
});

const UnlockBody = z.object({
  deviceSessionId: z.string().uuid(),
  deviceSecret: z.string().length(64),
  pin: z.string().regex(/^\d{4,8}$/),
});

export const unlockRoute = createRoute({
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
    429: { description: "Too many failed unlocks from this address or for this device session" },
  },
});

const CredentialItem = z.object({
  id: z.string(),
  kind: z.enum(["device_session", "passkey"]),
  name: z.string(),
  createdAt: z.date().nullable(),
  lastUsedAt: z.date().nullable(),
});

const listCredentialsRoute = createRoute({
  method: "get",
  path: "/v1/users/{id}/credentials",
  tags: ["auth"],
  operationId: "users.listCredentials",
  middleware: [requireUser()],
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      description: "Credentials",
      content: { "application/json": { schema: z.object({ items: z.array(CredentialItem) }) } },
    },
  },
});

const deleteCredentialRoute = createRoute({
  method: "delete",
  path: "/v1/users/{id}/credentials/{credId}",
  tags: ["auth"],
  operationId: "users.deleteCredential",
  middleware: [requireUser()],
  request: { params: z.object({ id: z.string(), credId: z.string() }) },
  responses: { 204: { description: "Revoked" } },
});

export function mountDeviceSessions(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.use("/v1/auth/device-sessions", requireUser());
  app.openapi(enrolRoute, async (c) => {
    const p = c.get("principal");
    if (p.kind !== "user") throw unauthorized("A user session is required to enrol a device");
    const body = c.req.valid("json");
    const secret = randomBytes(32).toString("hex");
    const releaseHash = await guardOf(deps).acquireHash();
    if (!releaseHash) throw tooManyRequests("Too many attempts; try again later");
    let pinHash: string;
    try {
      pinHash = await bcrypt.hash(body.pin, 10);
    } finally {
      releaseHash();
    }
    const [row] = await deps.db
      .insert(deviceSessions)
      .values({
        userId: p.userId,
        deviceName: body.deviceName,
        platform: body.platform,
        secretHash: sha256(secret),
        pinHash,
        passkeyId: body.passkeyCredentialId ?? null,
        roles: p.scopedDown ? p.roles : null,
      })
      .returning({ id: deviceSessions.id });
    if (!row) throw new Problem(500, "internal", "Internal Server Error", "Failed to create device session");
    return c.json({ deviceSessionId: row.id, deviceSecret: secret }, 201);
  });

  app.openapi(unlockRoute, async (c) => {
    const body = c.req.valid("json");
    const shed = async (refund: () => Promise<void>) => {
      await refund();
      throw tooManyRequests("Too many failed unlock attempts; try again later");
    };
    // Address slot only. The device buckets wait until the secret matches,
    // so a caller who lacks the secret cannot fill them.
    const refundAddress = await throttleFailures(c, deps, "unlock", undefined, "address");
    const releaseLookup = await guardOf(deps).acquireHash();
    if (!releaseLookup) await shed(refundAddress);
    let secretOk = false;
    try {
      const [row] = await deps.db
        .select({ secretHash: deviceSessions.secretHash })
        .from(deviceSessions)
        .where(and(eq(deviceSessions.id, body.deviceSessionId), isNull(deviceSessions.revokedAt)))
        .limit(1);
      secretOk = !!row && secretMatches(row.secretHash, body.deviceSecret);
      if (!secretOk) {
        await bcrypt.compare(body.pin, DUMMY_PIN_HASH);
        throw unauthorized("Unknown device session");
      }
    } finally {
      releaseLookup?.();
    }
    const releaseDevice = await guardOf(deps).acquireDevice(body.deviceSessionId);
    if (!releaseDevice) await shed(refundAddress);
    try {
      const releaseHash = await guardOf(deps).acquireHash();
      if (!releaseHash) await shed(refundAddress);
      try {
        // The address slot belongs to this request too. A full device bucket
        // must give it back, the same as one throttleFailures call would.
        let refundDevice: () => Promise<void>;
        try {
          refundDevice = await throttleFailures(c, deps, "unlock", body.deviceSessionId, "identifier");
        } catch (err) {
          await refundAddress();
          throw err;
        }
        const refundAll = async () => {
          await refundAddress();
          await refundDevice();
        };
        // The row lock serializes attempts on a device session, so a burst can't
        // all read "not locked" before the first failure is counted. Outcomes are
        // returned rather than thrown so a failure's update commits. Use only tx
        // while the lock is held. A query on deps.db would take a second pool
        // connection and can deadlock the pool.
        const outcome = await deps.db.transaction(async (tx) => {
          const [ds] = await tx
            .select()
            .from(deviceSessions)
            .where(and(eq(deviceSessions.id, body.deviceSessionId), isNull(deviceSessions.revokedAt)))
            .for("update");
          if (!ds || !secretMatches(ds.secretHash, body.deviceSecret)) return { kind: "unknown" } as const;
          if (ds.lockedUntil && ds.lockedUntil > new Date()) {
            return { kind: "locked", until: ds.lockedUntil } as const;
          }
          const owner = await tx.query.user.findFirst({ where: eq(userTable.id, ds.userId) });
          if (owner?.status !== "active") return { kind: "inactive" } as const;
          if (!ds.pinHash || !(await bcrypt.compare(body.pin, ds.pinHash))) {
            const failures = ds.pinFailures + 1;
            const revoke = failures >= MAX_FAILURES_BEFORE_REVOKE;
            const lock = !revoke && failures % MAX_FAILURES_BEFORE_LOCK === 0;
            await tx
              .update(deviceSessions)
              .set({
                pinFailures: failures,
                ...(lock ? { lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) } : {}),
                ...(revoke ? { revokedAt: new Date() } : {}),
              })
              .where(eq(deviceSessions.id, ds.id));
            if (revoke) await tx.delete(sessionTable).where(eq(sessionTable.deviceSessionId, ds.id));
            return { kind: "wrong-pin" } as const;
          }
          await tx
            .update(deviceSessions)
            .set({ pinFailures: 0, lockedUntil: null, lastUnlockAt: new Date() })
            .where(eq(deviceSessions.id, ds.id));
          return { kind: "unlocked", userId: ds.userId, roles: ds.roles as Role[] | null } as const;
        });
        if (outcome.kind === "unknown") throw unauthorized("Unknown device session");
        if (outcome.kind === "locked") {
          // The PIN was not read, so holding the slot would lock the owner out after lockedUntil passes.
          await refundAll();
          throw new Problem(423, "locked", "Locked", `Locked until ${outcome.until.toISOString()}`);
        }
        if (outcome.kind === "inactive" || outcome.kind === "wrong-pin") {
          throw unauthorized(outcome.kind === "inactive" ? "Unknown device session" : "Incorrect PIN");
        }
        await refundAll();
        const token = await deps.issueSession(outcome.userId, outcome.roles);
        await deps.db
          .update(sessionTable)
          .set({ deviceSessionId: body.deviceSessionId })
          .where(eq(sessionTable.token, token));
        const [ds] = await deps.db
          .select({ revokedAt: deviceSessions.revokedAt })
          .from(deviceSessions)
          .where(eq(deviceSessions.id, body.deviceSessionId));
        if (ds?.revokedAt) {
          await endSessionsOf(deps.db, body.deviceSessionId);
          throw unauthorized("Unknown device session");
        }
        return c.json({ token, scopedDown: outcome.roles !== null });
      } finally {
        releaseHash?.();
      }
    } finally {
      releaseDevice?.();
    }
  });

  app.openapi(listCredentialsRoute, async (c) => {
    const p = c.get("principal");
    const { id: userId } = c.req.valid("param");
    assertCanReadUser(p, userId);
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
    const { id: userId, credId } = c.req.valid("param");
    assertCanWriteUser(p, userId);
    const removed = await deps.db.transaction(async (tx) => {
      const ds = await tx
        .update(deviceSessions)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(deviceSessions.id, credId),
            eq(deviceSessions.userId, userId),
            isNull(deviceSessions.revokedAt),
          ),
        )
        .returning({ id: deviceSessions.id });
      const [existing] = ds.length
        ? ds
        : await tx
            .select({ id: deviceSessions.id })
            .from(deviceSessions)
            .where(and(eq(deviceSessions.id, credId), eq(deviceSessions.userId, userId)))
            .limit(1);
      if (existing) {
        await tx.delete(sessionTable).where(eq(sessionTable.deviceSessionId, credId));
        return "device" as const;
      }
      const pk = await tx
        .delete(passkeyTable)
        .where(and(eq(passkeyTable.id, credId), eq(passkeyTable.userId, userId)))
        .returning({ id: passkeyTable.id });
      return pk.length ? ("passkey" as const) : ("missing" as const);
    });
    if (removed === "missing") throw notFound("Credential not found");
    return c.body(null, 204);
  });
}
