import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import bcrypt from "bcryptjs";
import { and, eq, isNull } from "drizzle-orm";
import type { AppDeps } from "../app.js";
import {
  deviceSessions,
  passkey as passkeyTable,
  session as sessionTable,
  user as userTable,
} from "../db/schema/index.js";
import { notFound, Problem, tooManyRequests, unauthorized } from "../http/problems.js";
import { assertCanReadUser, assertCanWriteUser } from "../policy/users.js";
import { accountKeyForUser, failureIsBlocked, recordFailure, resetFailures } from "./accountLimit.js";
import { waitForPasswordWork } from "./passwordWork.js";
import type { PrincipalEnv } from "./principal.js";
import { requireUser } from "./principal.js";
import type { Role } from "./roles.js";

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
    429: { description: "Too many failed unlocks for this account" },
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
    const pinHash = await bcrypt.hash(body.pin, 10);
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
    const [row] = await deps.db
      .select()
      .from(deviceSessions)
      .where(and(eq(deviceSessions.id, body.deviceSessionId), isNull(deviceSessions.revokedAt)))
      .limit(1);
    if (!row || !secretMatches(row.secretHash, body.deviceSecret)) {
      await bcrypt.compare(body.pin, DUMMY_PIN_HASH);
      throw unauthorized("Unknown device session");
    }
    if (row.lockedUntil && row.lockedUntil > new Date()) {
      throw new Problem(423, "locked", "Locked", `Locked until ${row.lockedUntil.toISOString()}`);
    }
    const owner = await deps.db.query.user.findFirst({ where: eq(userTable.id, row.userId) });
    if (owner?.status !== "active") throw unauthorized("Unknown device session");
    const key = accountKeyForUser(row.userId);
    if (await failureIsBlocked(deps.db, key)) {
      throw tooManyRequests("Too many failed unlock attempts; try again later");
    }
    await waitForPasswordWork();
    const pinOk = !!row.pinHash && (await bcrypt.compare(body.pin, row.pinHash));
    // The device row lock covers the session insert. Revoke takes that same
    // lock before it deletes sessions, so it cannot miss this insert.
    // bcrypt ran above. Holding the lock across it would pin a pool connection.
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
      const current = await tx.query.user.findFirst({ where: eq(userTable.id, ds.userId) });
      if (current?.status !== "active") return { kind: "inactive" } as const;
      if (await failureIsBlocked(tx, key)) return { kind: "backoff" } as const;
      if (!pinOk) {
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
        await recordFailure(tx, key);
        return { kind: "wrong-pin" } as const;
      }
      await tx
        .update(deviceSessions)
        .set({ pinFailures: 0, lockedUntil: null, lastUnlockAt: new Date() })
        .where(eq(deviceSessions.id, ds.id));
      await resetFailures(tx, key);
      const token = await deps.issueSession(ds.userId, ds.roles as Role[] | null, tx, ds.id);
      const [fresh] = await tx
        .select({ revokedAt: deviceSessions.revokedAt })
        .from(deviceSessions)
        .where(eq(deviceSessions.id, ds.id))
        .for("update");
      if (fresh?.revokedAt) throw unauthorized("Unknown device session");
      return { kind: "unlocked", token, scopedDown: ds.roles !== null } as const;
    });
    if (outcome.kind === "unknown" || outcome.kind === "inactive")
      throw unauthorized("Unknown device session");
    if (outcome.kind === "locked") {
      throw new Problem(423, "locked", "Locked", `Locked until ${outcome.until.toISOString()}`);
    }
    if (outcome.kind === "backoff") throw tooManyRequests("Too many failed unlock attempts; try again later");
    if (outcome.kind === "wrong-pin") throw unauthorized("Incorrect PIN");
    return c.json({ token: outcome.token, scopedDown: outcome.scopedDown });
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
      // Same first lock as unlock. The session delete runs only after it.
      const [locked] = await tx
        .select({ id: deviceSessions.id, revokedAt: deviceSessions.revokedAt })
        .from(deviceSessions)
        .where(and(eq(deviceSessions.id, credId), eq(deviceSessions.userId, userId)))
        .for("update");
      if (locked) {
        if (!locked.revokedAt) {
          await tx
            .update(deviceSessions)
            .set({ revokedAt: new Date() })
            .where(eq(deviceSessions.id, locked.id));
        }
        await tx.delete(sessionTable).where(eq(sessionTable.deviceSessionId, locked.id));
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
