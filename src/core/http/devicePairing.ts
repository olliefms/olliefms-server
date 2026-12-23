import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { recordAudit } from "../../cli/audit.js";
import type { Tx } from "../../db/client.js";
import { redeemDemoCode } from "../../demo/codes.js";
import { problemResponse, singleLine } from "../../http/fields.js";
import { refuseIdempotencyKey } from "../../http/idempotency.js";
import { payloadTooLargeResponse } from "../../http/problemResponses.js";
import { credentialsRejected, deviceRevoked, notFound, Problem } from "../../http/problems.js";
import { UUID_RE } from "../../ids.js";
import { classifyRoute } from "../../policy/credentials.js";
import { assertCoversTruckDevice } from "../../policy/devices.js";
import { TRUCK_DEVICE_SCOPES } from "../auth/deviceScopes.js";
import { findDevice } from "../auth/devices.js";
import {
  cancelPairing,
  createPairing,
  findPairing,
  PAIRING_MINUTES,
  type PairingRecord,
  pairingLink,
  pairingStatus,
  principalActive,
  redeemPairing,
  showCode,
} from "../auth/pairing.js";
import { type PrincipalEnv, requireScope } from "../auth/principal.js";
import { covers, SCOPE } from "../auth/scopes.js";
import { deviceWrite } from "./adminWrite.js";
import type { AppDeps } from "./deps.js";

// Pairing a tablet with a one-time code (src/core/auth/pairing.ts,
// docs/operations/truck-tablets.md). The office makes, watches and cancels
// codes; the tablet, holding no credential yet, redeems one.

const Pairing = z
  .object({
    id: z.string(),
    truckId: z.string(),
    name: z.string().openapi({ description: "The device's name" }),
    deviceId: z.string().nullable().openapi({
      description: "The device the code is for, or the one it made once used; null while a new one waits",
    }),
    status: z.enum(["waiting", "used", "cancelled", "expired"]),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    usedAt: z.string().datetime().nullable(),
  })
  .openapi("DevicePairing");

const CreateBody = z
  .union([
    z
      .object({
        truckId: z.string().regex(UUID_RE, "must be a uuid"),
        name: singleLine(80).openapi({ description: "What to call the new device" }),
      })
      .strict(),
    z.object({ deviceId: z.string().regex(UUID_RE, "must be a uuid") }).strict(),
  ])
  .openapi("DevicePairingCreate", {
    description: "A new device for a truck, or the device that gets a new secret",
  });

const params = z.object({ id: z.string() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const NO_STORE = { "cache-control": "no-store" } as const;
const NO_KEY = "An Idempotency-Key is refused with 400: the response holds a secret.";

const read = { kind: "scoped", scopes: [SCOPE.devicesRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.devicesWrite] } as const;

const createCodeRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/devices/pairing-codes",
    tags: ["devices"],
    operationId: "devices.createPairingCode",
    summary: "Make a one-time code that pairs a tablet",
    description:
      `The code works once, within ${PAIRING_MINUTES} minutes, and is shown in this response only. Show link as a ` +
      "QR code for the tablet to scan, and code for typing. With truckId and name it makes a new device; with " +
      "deviceId it gives that device a new secret, and the tablet that held the old one stops working when the code " +
      "is used. A new code cancels the one waiting for the same truck. The caller must hold every truck-device " +
      `scope, now and when the code is used. ${NO_KEY}`,
    middleware: [requireScope(SCOPE.devicesWrite), refuseIdempotencyKey(NO_KEY)],
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: {
        description: "The code",
        content: json(
          z.object({
            pairing: Pairing,
            code: z.string().openapi({ example: "7KQ4M-X2B9T" }),
            link: z.string().openapi({ description: "Opens the tablet app with the server and the code" }),
          }),
        ),
      },
      400: problemResponse("A bad body, or an Idempotency-Key (validation)"),
      403: problemResponse("insufficient_scope naming the first scope missing, or a device (forbidden)"),
      404: problemResponse("No such device (not-found)"),
      409: problemResponse(
        "No such truck, or it is archived (asset-unavailable); the device is revoked (device-revoked) or " +
          "disabled (device-disabled)",
      ),
      413: payloadTooLargeResponse("1 MiB"),
    },
  }),
  write,
);

const getCodeRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/devices/pairing-codes/{id}",
    tags: ["devices"],
    operationId: "devices.getPairingCode",
    summary: "Whether a pairing code was used",
    description: "Never shows the code. Ask every few seconds while showing it; stop once it is not waiting.",
    middleware: [requireScope(SCOPE.devicesRead)],
    request: { params },
    responses: {
      200: { description: "The pairing", content: json(Pairing) },
      404: problemResponse("No such pairing code (not-found)"),
    },
  }),
  read,
);

const cancelCodeRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/devices/pairing-codes/{id}",
    tags: ["devices"],
    operationId: "devices.cancelPairingCode",
    summary: "Cancel a pairing code",
    description: "A waiting code stops working. One used, cancelled or expired already is left as it is.",
    middleware: [requireScope(SCOPE.devicesWrite)],
    request: { params },
    responses: {
      200: { description: "The pairing as it is now", content: json(Pairing) },
      403: problemResponse("A device (forbidden)"),
      404: problemResponse("No such pairing code (not-found)"),
    },
  }),
  write,
);

const pairRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/devices/pair",
    tags: ["devices"],
    operationId: "devices.pair",
    summary: "Redeem a pairing code for a device secret",
    description:
      "For the tablet. Public: the code is the credential, and any Authorization header is ignored. Case, spaces " +
      "and hyphens in the code do not matter. Keep the device id and secret and unlock with them " +
      "(devices.unlock); the secret is shown in this response only. If the response is lost, make another code.",
    request: {
      body: { content: json(z.object({ code: z.string().min(1).max(64) }).strict()), required: true },
    },
    responses: {
      200: {
        description: "Paired",
        content: json(
          z.object({
            device: z.object({ id: z.string(), name: z.string() }),
            truck: z.object({ id: z.string(), unitNumber: z.string() }),
            secret: z.string(),
          }),
        ),
      },
      400: problemResponse("A bad body (validation)"),
      401: problemResponse("The code is wrong, used, cancelled or expired (unauthorized)"),
      403: problemResponse("A page on another site (forbidden), as for devices.unlock"),
      413: payloadTooLargeResponse("64 KiB"),
      429: {
        ...problemResponse(
          "Too many codes tried from this client network (too-many-requests). Wait Retry-After seconds.",
        ),
        headers: z.object({
          "Retry-After": z.string().openapi({ description: "Whole seconds until the next try is admitted" }),
        }),
      },
    },
  }),
  { kind: "public" },
);

const present = (row: PairingRecord): z.infer<typeof Pairing> => ({
  id: row.id,
  truckId: row.truckId,
  name: row.name,
  deviceId: row.deviceId,
  status: pairingStatus(row),
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString(),
  expiresAt: row.expiresAt.toISOString(),
  usedAt: row.usedAt?.toISOString() ?? null,
});

const noSuchCode = () => notFound("Pairing code not found");

export function mountDevicePairing(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(createCodeRoute, async (c) => {
    const body = c.req.valid("json");
    const draft = { target: null as string | null, detail: {} as Record<string, unknown> };
    const made = await deviceWrite(c, deps, "device pairing-code create", draft, async (tx, current, p) => {
      assertCoversTruckDevice(current, c.get("scopePrefix"));
      let input: { truckId: string; name: string; deviceId: string | null };
      if ("deviceId" in body) {
        draft.target = body.deviceId.toLowerCase();
        draft.detail.deviceId = draft.target;
        const known = await findDevice(tx, body.deviceId);
        if (!known) throw notFound("Device not found");
        if (known.revokedAt !== null) throw deviceRevoked();
        if (known.principalStatus !== "active")
          throw new Problem(409, "device-disabled", "Conflict", "The device is disabled; enable it first");
        input = { truckId: known.truckId, name: known.name, deviceId: known.id };
      } else {
        input = { truckId: body.truckId.toLowerCase(), name: body.name, deviceId: null };
      }
      draft.detail.truckId = input.truckId;
      const out = await createPairing(tx, { ...input, createdBy: p.principalId });
      draft.target = out.pairing.id;
      draft.detail.pairingId = out.pairing.id;
      draft.detail.expiresAt = out.pairing.expiresAt.toISOString();
      return out;
    });
    const code = showCode(made.code);
    return c.json(
      { pairing: present(made.pairing), code, link: pairingLink(deps.config.publicBaseUrl, code) },
      201,
      NO_STORE,
    );
  });

  app.openapi(getCodeRoute, async (c) => {
    const row = await findPairing(deps.db, c.req.valid("param").id);
    if (!row) throw noSuchCode();
    return c.json(present(row), 200);
  });

  app.openapi(cancelCodeRoute, async (c) => {
    const { id } = c.req.valid("param");
    const target = UUID_RE.test(id) ? id.toLowerCase() : null;
    const draft = { target, detail: { pairingId: target } as Record<string, unknown> };
    const row = await deviceWrite(c, deps, "device pairing-code cancel", draft, async (tx) => {
      const done = await cancelPairing(tx, id);
      if (!done) throw noSuchCode();
      const { truckId, deviceId } = done.pairing;
      Object.assign(draft.detail, { truckId, deviceId, changed: done.changed });
      return done.pairing;
    });
    return c.json(present(row), 200);
  });

  // Whoever made the code may still pair a tablet: with built-in accounts, what
  // the account is entitled to now; else its principal is active.
  const makerMay = async (tx: Tx, principalId: string): Promise<boolean> => {
    if (!deps.builtin) return principalActive(tx, principalId);
    const entitled = await deps.builtin.entitlement(tx, principalId);
    return (
      entitled !== null && [SCOPE.devicesWrite, ...TRUCK_DEVICE_SCOPES].every((s) => covers(entitled, s))
    );
  };

  // The principal is ignored: the code in the body is the credential.
  app.openapi(pairRoute, async (c) => {
    const { code } = c.req.valid("json");
    const done = await deps.db.transaction(
      async (tx) => {
        const out = await redeemPairing(tx, code, makerMay);
        if (!out) {
          // Not a one-time code: a demo company's may be used again and again.
          const demo = await redeemDemoCode(tx, code);
          if (!demo) return undefined;
          await recordAudit(
            tx,
            "device pair",
            {
              target: demo.device.id,
              detail: {
                demoCodeId: demo.codeId,
                truckId: demo.truck.id,
                deviceId: demo.device.id,
                again: demo.device.secretRotatedAt !== null,
                credentialsDeleted: demo.credentialsDeleted,
              },
            },
            { result: "ok" },
            { osUser: "(api)", actorPrincipalId: demo.madeBy, actorClientId: null },
          );
          return { ...demo, kind: "paired" as const };
        }
        const { pairing } = out;
        await recordAudit(
          tx,
          "device pair",
          {
            target: pairing.deviceId ?? pairing.id,
            detail: {
              pairingId: pairing.id,
              truckId: pairing.truckId,
              deviceId: pairing.deviceId,
              ...(out.kind === "paired"
                ? {
                    again: out.device.secretRotatedAt !== null,
                    credentialsDeleted: out.credentialsDeleted,
                  }
                : {}),
            },
          },
          out.kind === "paired" ? { result: "ok" } : { result: "refused", refusal: "unauthorized" },
          // The code acts for whoever made it.
          { osUser: "(api)", actorPrincipalId: pairing.createdBy, actorClientId: null },
        );
        return out;
      },
      { isolationLevel: "read committed" },
    );
    // A demo's truck is given a fresh trip.
    if (done && "codeId" in done) deps.jobs?.wake();
    if (done?.kind !== "paired")
      throw credentialsRejected("The code is wrong, was already used, or has expired. Ask for a new one");
    return c.json(
      { device: { id: done.device.id, name: done.device.name }, truck: done.truck, secret: done.secret },
      200,
      NO_STORE,
    );
  });
}
