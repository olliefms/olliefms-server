import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Db, Tx } from "../../db/client.js";
import { adminAudit } from "../../db/schema/index.js";
import { refuseIdempotencyKey, replayOrRun } from "../../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../../http/pagination.js";
import { payloadTooLargeResponse } from "../../http/problemResponses.js";
import { credentialsRejected, deviceRevoked, notFound, Problem } from "../../http/problems.js";
import { UUID_RE } from "../../ids.js";
import { classifyRoute } from "../../policy/credentials.js";
import {
  assertCanManageDevices,
  assertCoversTruckDevice,
  type DeviceView,
  presentDevice,
} from "../../policy/devices.js";
import { assertStillHolds, currentAuthority } from "../auth/authority.js";
import {
  type DeviceWithStatus,
  enrolDevice,
  findDevice,
  listDevices,
  revokeDevice,
  rotateDeviceSecret,
  unlockDevice,
} from "../auth/devices.js";
import {
  clientIdOf,
  errorCodeOrName,
  isSignedIn,
  type PrincipalEnv,
  requireScope,
  type SignedIn,
  signInRequired,
} from "../auth/principal.js";
import { SCOPE } from "../auth/scopes.js";
import type { AppDeps } from "./deps.js";

// Truck-bound device credentials over HTTP, in either mode. Enrol, rotate and
// revoke need devices:write and a person or service; reading needs
// devices:read; unlock is public and takes the device secret alone. No PIN, no
// lockout: the secret is 256 random bits. A secret is shown once, in the enrol
// or rotate response, and is never stored, logged, audited or replayed.

const NO_CONTROL = /^[^\p{Cc}]+$/u;

const Device = z
  .object({
    id: z.string(),
    truckId: z.string(),
    name: z.string(),
    status: z.enum(["active", "disabled", "revoked"]).openapi({
      description:
        "revoked is terminal. disabled: the device's principal is disabled, and it can be enabled again.",
    }),
    scopes: z.array(z.string()).openapi({
      description:
        "What the device may do now, with the prefix: it follows the company's and the truck's tablet settings",
    }),
    ownSettings: z.boolean().openapi({
      description:
        "Its truck sets some tablet settings itself; false: it follows the company's (/v1/trucks/{id}/tablet-settings)",
    }),
    enrolledBy: z.string().openapi({ description: "The principal that enrolled the device" }),
    createdAt: z.string().datetime(),
    secretRotatedAt: z.string().datetime().nullable(),
    lastUnlockAt: z.string().datetime().nullable(),
    revokedAt: z.string().datetime().nullable(),
    lastSeenAt: z.string().datetime().nullable().openapi({
      description: "When it last called the server, within a few minutes; null: never",
    }),
    health: z
      .object({
        batteryPercent: z.number().int().nullable(),
        onPower: z.boolean().nullable(),
        appVersion: z.string(),
        osVersion: z.string().nullable(),
        unsent: z.number().int().nullable().openapi({
          description: "Things saved on the tablet that the server had not had yet",
        }),
        reportedAt: z.string().datetime(),
      })
      .nullable()
      .openapi({ description: "What the tablet last said of itself (PUT /v1/me/health); null: nothing yet" }),
  })
  .openapi("Device");

const WithSecret = z.object({
  device: Device,
  secret: z.string().openapi({
    description: "The device secret. Shown in this response only; the server keeps a hash of it.",
  }),
});

const EnrolBody = z
  .object({
    truckId: z
      .string()
      .regex(UUID_RE, "must be a uuid")
      .openapi({ description: "The truck the device belongs to" }),
    name: z.string().trim().min(1).max(80).regex(NO_CONTROL),
  })
  .strict();

const UnlockBody = z.object({ secret: z.string().min(1).max(512) }).strict();

const DeviceId = z.object({ id: z.string() });

const ListQuery = listParamsSchema.extend({
  truckId: z.string().regex(UUID_RE, "must be a uuid").optional(),
});

const problemResponse = (description: string) => ({
  description,
  content: {
    "application/problem+json": {
      schema: z.object({
        type: z.string(),
        title: z.string(),
        status: z.number().int(),
        detail: z.string().optional(),
      }),
    },
  },
});

const NO_STORE = { "cache-control": "no-store" } as const;
const NO_IDEMPOTENCY =
  "An Idempotency-Key is refused with 400: the response holds a secret, which is never stored for a replay.";

// A secret-bearing response is never recorded, so a retry can never replay it.
const refuseKey = () => refuseIdempotencyKey(NO_IDEMPOTENCY);

const read = { kind: "scoped", scopes: [SCOPE.devicesRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.devicesWrite] } as const;

const enrolRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/devices",
    tags: ["devices"],
    operationId: "devices.enrol",
    summary: "Enrol a device for a truck",
    description:
      "Creates the device and its principal, for an existing truck that is not archived. What it may do follows the company's and the truck's tablet " +
      "settings, now and later. The caller must hold every truck-device scope, whatever is switched on (a plain " +
      `scope covers its :self form). A device cannot enrol another. ${NO_IDEMPOTENCY}`,
    middleware: [requireScope(SCOPE.devicesWrite), refuseKey()],
    request: { body: { content: { "application/json": { schema: EnrolBody } }, required: true } },
    responses: {
      201: { description: "Enrolled", content: { "application/json": { schema: WithSecret } } },
      400: problemResponse("A bad body, or an Idempotency-Key (validation)"),
      403: problemResponse("insufficient_scope naming the first scope missing, or a device (forbidden)"),
      409: problemResponse("No such truck, or the truck is archived (asset-unavailable)"),
      413: payloadTooLargeResponse("1 MiB"),
    },
  }),
  write,
);

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/devices",
    tags: ["devices"],
    operationId: "devices.list",
    summary: "List devices, ordered by id",
    middleware: [requireScope(SCOPE.devicesRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Devices",
        content: {
          "application/json": {
            schema: z.object({ items: z.array(Device), nextCursor: z.string().nullable() }),
          },
        },
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  read,
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/devices/{id}",
    tags: ["devices"],
    operationId: "devices.get",
    summary: "Read one device",
    middleware: [requireScope(SCOPE.devicesRead)],
    request: { params: DeviceId },
    responses: {
      200: { description: "The device", content: { "application/json": { schema: Device } } },
      404: problemResponse("No such device (not-found)"),
    },
  }),
  read,
);

const rotateRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/devices/{id}/rotate-secret",
    tags: ["devices"],
    operationId: "devices.rotateSecret",
    summary: "Give a device a new secret",
    description: `The old secret stops unlocking and every bearer the device holds stops working. ${NO_IDEMPOTENCY}`,
    middleware: [requireScope(SCOPE.devicesWrite), refuseKey()],
    request: { params: DeviceId },
    responses: {
      200: { description: "The new secret", content: { "application/json": { schema: WithSecret } } },
      400: problemResponse("An Idempotency-Key (validation)"),
      403: problemResponse("A device (forbidden)"),
      404: problemResponse("No such device (not-found)"),
      409: problemResponse("The device is revoked (device-revoked)"),
      413: payloadTooLargeResponse("1 MiB"),
    },
  }),
  write,
);

const revokeRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/devices/{id}/revoke",
    tags: ["devices"],
    operationId: "devices.revoke",
    summary: "Revoke a device",
    description:
      "Terminal: every bearer stops working at once, open streams end within a heartbeat, the secret stops " +
      "unlocking, and the device's principal is disabled and cannot be enabled again. Revoking a revoked " +
      "device changes nothing. Accepts Idempotency-Key.",
    middleware: [requireScope(SCOPE.devicesWrite)],
    request: { params: DeviceId },
    responses: {
      200: { description: "The device as it is now", content: { "application/json": { schema: Device } } },
      403: problemResponse("A device (forbidden)"),
      404: problemResponse("No such device (not-found)"),
      409: problemResponse("idempotency-in-progress"),
      413: payloadTooLargeResponse("1 MiB"),
      422: problemResponse("The Idempotency-Key was used for another request (idempotency-mismatch)"),
    },
  }),
  write,
);

const unlockRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/devices/{id}/unlock",
    tags: ["devices"],
    operationId: "devices.unlock",
    summary: "Exchange a device secret for a bearer",
    description:
      "Public: the secret is the credential, and any Authorization header is ignored. There is no PIN and no " +
      "lockout. An unknown device, a wrong secret, a revoked device and a disabled one all get the same 401. " +
      "The bearer (olldv_…) lasts DEVICE_CREDENTIAL_MINUTES; unlock again before it expires.",
    request: {
      params: DeviceId,
      body: { content: { "application/json": { schema: UnlockBody } }, required: true },
    },
    responses: {
      200: {
        description: "Unlocked",
        content: {
          "application/json": {
            schema: z.object({
              token: z.string().openapi({ description: "Send as Authorization: Bearer" }),
              expiresAt: z.string().datetime(),
            }),
          },
        },
      },
      400: problemResponse("A bad body (validation)"),
      401: problemResponse(
        "Unknown device, wrong secret, or the device is revoked or disabled (unauthorized)",
      ),
      403: problemResponse(
        "An Origin a page on another site could send: an http or https origin neither this server's nor listed " +
          "in CORS_ORIGINS, null, or a malformed one (forbidden). A device sends none; an app scheme is allowed.",
      ),
      413: payloadTooLargeResponse("64 KiB"),
      429: {
        ...problemResponse(
          "Too many unlocks from this client network (too-many-requests). Wait Retry-After seconds. " +
            "Answered before the body is read, unless RATE_LIMIT is off.",
        ),
        headers: z.object({
          "Retry-After": z
            .string()
            .openapi({ description: "Whole seconds until the next unlock is admitted" }),
        }),
      },
    },
  }),
  { kind: "public" },
);

const caller = (c: Context<PrincipalEnv>): SignedIn => {
  const p = c.get("principal");
  if (!isSignedIn(p)) throw signInRequired(c);
  return p;
};

const noSuchDevice = () => notFound("Device not found");
const unlockRefused = () => credentialsRejected("Unknown device, or the secret is wrong");

type AuditCommand = "device enrol" | "device rotate-secret" | "device revoke";

// One admin_audit row per management call: in the transaction of the change,
// or on its own once a refusal has rolled that back. No event. The row holds
// ids, counts, the credential kind and the problem type only, never a secret.
function auditor(c: Context<PrincipalEnv>, p: SignedIn, command: AuditCommand, target: string | null) {
  const detail: Record<string, unknown> = {
    ...(target === null ? {} : { deviceId: target }),
    credentialKind: p.kind,
  };
  const record = (store: Pick<Db, "insert">, result: "ok" | "refused", extra: Record<string, unknown> = {}) =>
    store.insert(adminAudit).values({
      command,
      target: (extra.deviceId as string | undefined) ?? target,
      osUser: "(api)",
      actorPrincipalId: p.principalId,
      actorClientId: clientIdOf(p),
      result,
      detail: { ...detail, ...extra },
    });
  return {
    record,
    // A refusal whose row cannot be written still answers as the refusal.
    async refused(db: Db, err: unknown) {
      if (!(err instanceof Problem)) return;
      await record(db, "refused", { refusal: err.slug }).catch((failure: unknown) => {
        console.error(
          `admin_audit: the refusal of ${command} was not recorded (${errorCodeOrName(failure)})`,
        );
      });
    },
    prefix: c.get("scopePrefix"),
  };
}

const idOf = (given: string) => (UUID_RE.test(given) ? given.toLowerCase() : null);

export function mountDevices(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  // The caller's authority now, first in the change's transaction
  // (src/core/auth/authority.ts), and devices:write still held.
  const managerNow = async (tx: Tx, p: SignedIn, prefix: string) => {
    const current = await currentAuthority(tx, deps.builtin, p);
    assertStillHolds(current, SCOPE.devicesWrite, prefix);
    return current;
  };

  const view = (p: SignedIn, row: DeviceWithStatus, prefix: string) =>
    presentDevice(p, row, prefix) as DeviceView;

  app.openapi(enrolRoute, async (c) => {
    const p = caller(c);
    const body = c.req.valid("json");
    const audit = auditor(c, p, "device enrol", null);
    try {
      assertCoversTruckDevice(p, audit.prefix);
      const enrolled = await deps.db.transaction(
        async (tx) => {
          // Judged again on the caller's authority now, never only on what it
          // held when its token was minted.
          assertCoversTruckDevice(await managerNow(tx, p, audit.prefix), audit.prefix);
          const made = await enrolDevice(tx, {
            truckId: body.truckId.toLowerCase(),
            name: body.name,
            enrolledBy: p.principalId,
          });
          await audit.record(tx, "ok", { deviceId: made.device.id, truckId: made.device.truckId });
          return made;
        },
        { isolationLevel: "read committed" },
      );
      return c.json(
        { device: view(p, enrolled.device, audit.prefix), secret: enrolled.secret },
        201,
        NO_STORE,
      );
    } catch (err) {
      await audit.refused(deps.db, err);
      throw err;
    }
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, cursor, truckId } = c.req.valid("query");
    const rows = await listDevices(deps.db, {
      truckId: truckId?.toLowerCase(),
      after: cursor ? decodeIdCursor(cursor).id : undefined,
      limit: limit + 1,
    });
    const { items, nextCursor } = page(rows, limit, (row) => ({ id: row.id }));
    const prefix = c.get("scopePrefix");
    return c.json({ items: items.map((row) => view(p, row, prefix)), nextCursor }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const row = await findDevice(deps.db, c.req.valid("param").id);
    if (!row) throw noSuchDevice();
    return c.json(view(p, row, c.get("scopePrefix")), 200);
  });

  app.openapi(rotateRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const audit = auditor(c, p, "device rotate-secret", id);
    try {
      assertCanManageDevices(p);
      const rotated = await deps.db.transaction(
        async (tx) => {
          await managerNow(tx, p, audit.prefix);
          const done = id === null ? undefined : await rotateDeviceSecret(tx, id);
          if (!done) throw noSuchDevice();
          if (done.kind === "revoked") throw deviceRevoked();
          await audit.record(tx, "ok", {
            truckId: done.device.truckId,
            credentialsDeleted: done.credentialsDeleted,
          });
          return done;
        },
        { isolationLevel: "read committed" },
      );
      return c.json({ device: view(p, rotated.device, audit.prefix), secret: rotated.secret }, 200, NO_STORE);
    } catch (err) {
      await audit.refused(deps.db, err);
      throw err;
    }
  });

  app.openapi(revokeRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const audit = auditor(c, p, "device revoke", id);
    // What an Idempotency-Key is matched on: one spelling for each device.
    const path = id === null ? c.req.path : `/v1/devices/${id}/revoke`;
    try {
      assertCanManageDevices(p);
      const { body } = await replayOrRun(
        deps.db,
        c.req.header("idempotency-key"),
        p,
        "POST",
        path,
        async (tx) => {
          const done = id === null ? undefined : await revokeDevice(tx, id);
          if (!done) throw noSuchDevice();
          await audit.record(tx, "ok", {
            truckId: done.device.truckId,
            changed: done.changed,
            credentialsDeleted: done.credentialsDeleted,
          });
          return { status: 200, body: view(p, done.device, audit.prefix) };
        },
        { isolationLevel: "read committed" },
        (tx) => managerNow(tx, p, audit.prefix),
      );
      return c.json(body as DeviceView, 200);
    } catch (err) {
      await audit.refused(deps.db, err);
      throw err;
    }
  });

  // The principal is ignored: the secret in the body is the credential.
  app.openapi(unlockRoute, async (c) => {
    const { secret } = c.req.valid("json");
    const unlocked = await unlockDevice(
      deps.db,
      c.req.valid("param").id,
      secret,
      deps.config.deviceCredentialMinutes,
    );
    if (!unlocked) throw unlockRefused();
    return c.json({ token: unlocked.token, expiresAt: unlocked.expiresAt.toISOString() }, 200, NO_STORE);
  });
}
