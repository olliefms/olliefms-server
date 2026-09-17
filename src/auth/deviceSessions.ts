import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import bcrypt from "bcryptjs";
import { and, eq, isNull } from "drizzle-orm";
import type { AppDeps } from "../app.js";
import { deviceSessions, passkey as passkeyTable, user as userTable } from "../db/schema/index.js";
import { notFound, Problem, unauthorized, validation } from "../http/problems.js";
import { assertCanReadUser, assertCanWriteUser } from "../policy/users.js";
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
  pin: z
    .string()
    .regex(/^\d{4,8}$/)
    .optional(),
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
    if (!body.pin && !body.passkeyCredentialId) {
      throw validation([
        { code: "custom", message: "Provide a pin or a passkeyCredentialId", path: ["pin"] },
      ]);
    }
    const secret = randomBytes(32).toString("hex");
    const [row] = await deps.db
      .insert(deviceSessions)
      .values({
        userId: p.userId,
        deviceName: body.deviceName,
        platform: body.platform,
        secretHash: sha256(secret),
        pinHash: body.pin ? await bcrypt.hash(body.pin, 10) : null,
        passkeyId: body.passkeyCredentialId ?? null,
        roles: p.scopedDown ? p.roles : null,
      })
      .returning({ id: deviceSessions.id });
    if (!row) throw new Problem(500, "internal", "Internal Server Error", "Failed to create device session");
    return c.json({ deviceSessionId: row.id, deviceSecret: secret }, 201);
  });

  app.openapi(unlockRoute, async (c) => {
    const body = c.req.valid("json");
    const ds = await deps.db.query.deviceSessions.findFirst({
      where: and(eq(deviceSessions.id, body.deviceSessionId), isNull(deviceSessions.revokedAt)),
    });
    if (!ds || !secretMatches(ds.secretHash, body.deviceSecret)) {
      await bcrypt.compare(body.pin, DUMMY_PIN_HASH);
      throw unauthorized("Unknown device session");
    }
    if (ds.lockedUntil && ds.lockedUntil > new Date()) {
      throw new Problem(423, "locked", "Locked", `Locked until ${ds.lockedUntil.toISOString()}`);
    }
    const owner = await deps.db.query.user.findFirst({ where: eq(userTable.id, ds.userId) });
    if (owner?.status !== "active") throw unauthorized("Unknown device session");
    if (!ds.pinHash || !(await bcrypt.compare(body.pin, ds.pinHash))) {
      const failures = ds.pinFailures + 1;
      const revoke = failures >= MAX_FAILURES_BEFORE_REVOKE;
      const lock = !revoke && failures % MAX_FAILURES_BEFORE_LOCK === 0;
      await deps.db
        .update(deviceSessions)
        .set({
          pinFailures: failures,
          lockedUntil: lock ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null,
          ...(revoke ? { revokedAt: new Date() } : {}),
        })
        .where(eq(deviceSessions.id, ds.id));
      throw unauthorized("Incorrect PIN");
    }
    const token = await deps.issueSession(ds.userId, ds.roles as Role[] | null);
    await deps.db
      .update(deviceSessions)
      .set({ pinFailures: 0, lockedUntil: null, lastUnlockAt: new Date() })
      .where(eq(deviceSessions.id, ds.id));
    return c.json({ token, scopedDown: ds.roles !== null });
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
    const ds = await deps.db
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
    if (ds.length) return c.body(null, 204);
    const pk = await deps.db
      .delete(passkeyTable)
      .where(and(eq(passkeyTable.id, credId), eq(passkeyTable.userId, userId)))
      .returning({ id: passkeyTable.id });
    if (pk.length) return c.body(null, 204);
    throw notFound("Credential not found");
  });
}
