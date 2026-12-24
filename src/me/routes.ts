import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { asc, eq, inArray } from "drizzle-orm";
import { lockBuiltinUser, renameBuiltinUser, revokeUserCredentials } from "../core/auth/builtinAccount.js";
import { BUILTIN_ISSUER } from "../core/auth/directory.js";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Db, Tx } from "../db/client.js";
import {
  driver,
  principal,
  type TRAILER_OWNERSHIPS,
  TRAILER_TYPES,
  terminal,
  trailer,
  truck,
} from "../db/schema/index.js";
import { featureOn } from "../features/store.js";
import { fleetToday } from "../fleet/common.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
  regionCode,
} from "../fleet/http.js";
import { problemResponse, singleLine, timeZone } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { forbidden, Problem } from "../http/problems.js";
import { Defect } from "../maintenance/defectRoutes.js";
import { openDefectsOn, ownEquipment } from "../maintenance/defects.js";
import { dueItems } from "../maintenance/due.js";
import { Due } from "../maintenance/routes.js";
import { classifyRoute } from "../policy/credentials.js";
import { presentDefect } from "../policy/maintenance.js";
import { tenantTunables } from "../tenancy/settings.js";
import { availableTrailers, hookOwnTrailers } from "./trailers.js";

// The rest of /v1/me (decisions ME1-ME5): the caller's preferences, the
// equipment they drive now, hooking and dropping its trailers, and signing
// out everywhere (built-in mode). Routes that already serve a driver through
// :self scopes (trips, expenses, documents) are not copied here (ME6).

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const route = <T extends Parameters<typeof createRoute>[0]>(r: T, scope: Scope) =>
  classifyRoute(createRoute({ tags: ["me"], ...r, middleware: [requireScope(scope)] }), {
    kind: "scoped",
    scopes: [scope],
  });

export const DISTANCE_UNITS = ["mi", "km"] as const;
const TIME_ZONE_SOURCES = ["user", "terminal", "company", "default"] as const;

export const Preferences = z
  .object({
    timeZone: z.string().nullable().openapi({
      description: "Set by the person; null: apps use the device's zone, the server the effective one",
    }),
    distanceUnit: z.enum(DISTANCE_UNITS).nullable(),
    language: z.string().nullable().openapi({ description: "A BCP 47 language tag, such as en-US" }),
    effectiveTimeZone: z.string().openapi({
      description:
        "The zone the server uses for this person's emails, alerts, scheduled sends, reports and day " +
        "boundaries: their own, else their home terminal's, else the company's (the default terminal's), else UTC",
    }),
    effectiveTimeZoneSource: z.enum(TIME_ZONE_SOURCES),
  })
  .openapi("Preferences");
export type PreferencesBody = z.infer<typeof Preferences>;

// The caller's preferences and the zone the server uses for them.
export async function preferencesOf(db: Pick<Tx, "select">, p: SignedIn): Promise<PreferencesBody> {
  const [own] =
    p.kind === "device"
      ? []
      : await db
          .select({
            timeZone: principal.timeZone,
            distanceUnit: principal.distanceUnit,
            language: principal.language,
          })
          .from(principal)
          .where(eq(principal.id, p.principalId));
  const prefs = {
    timeZone: own?.timeZone ?? null,
    distanceUnit: own?.distanceUnit ?? null,
    language: own?.language ?? null,
  };
  if (prefs.timeZone) return { ...prefs, effectiveTimeZone: prefs.timeZone, effectiveTimeZoneSource: "user" };
  // The home terminal: a driver's, or a device's truck's.
  const home =
    p.kind === "device"
      ? await db
          .select({ tz: terminal.timezone })
          .from(truck)
          .innerJoin(terminal, eq(terminal.id, truck.terminalId))
          .where(eq(truck.id, p.truckId))
      : p.driverProfileId && idOf(p.driverProfileId)
        ? await db
            .select({ tz: terminal.timezone })
            .from(driver)
            .innerJoin(terminal, eq(terminal.id, driver.terminalId))
            .where(eq(driver.id, p.driverProfileId))
        : [];
  if (home[0]) return { ...prefs, effectiveTimeZone: home[0].tz, effectiveTimeZoneSource: "terminal" };
  const [company] = await db
    .select({ tz: terminal.timezone })
    .from(terminal)
    .where(eq(terminal.isDefault, true));
  return company
    ? { ...prefs, effectiveTimeZone: company.tz, effectiveTimeZoneSource: "company" }
    : { ...prefs, effectiveTimeZone: "UTC", effectiveTimeZoneSource: "default" };
}

const MePatch = z
  .object({
    timeZone: timeZone.nullable().optional().openapi({ description: "An IANA name; null clears it" }),
    distanceUnit: z.enum(DISTANCE_UNITS).nullable().optional(),
    language: z
      .string()
      .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, "must be a BCP 47 language tag, such as en-US")
      .max(35)
      .nullable()
      .optional(),
    displayName: singleLine(200)
      .optional()
      .openapi({
        description:
          "Built-in sign-in only: your name as others see it. With an external identity provider it comes from " +
          "there (409 managed-by-issuer).",
      }),
  })
  .strict()
  .openapi("MePatch");

const MeUpdated = z
  .object({ id: z.string(), displayName: z.string(), preferences: Preferences })
  .openapi("MeUpdated");

const patchRoute = route(
  {
    method: "patch",
    path: "/v1/me",
    operationId: "me.update",
    summary: "Change your own preferences",
    description:
      "Time zone, distance unit and language are optional: apps use the device's own when unset, and the API " +
      "itself always answers in UTC and miles. Hours of service always goes by the home " +
      `terminal's zone whatever is set here. Only the fields given change; null clears one. ${IDEMPOTENT}`,
    request: { body: { content: json(MePatch), required: true } },
    responses: {
      200: { description: "You, as you are now", content: json(MeUpdated) },
      400: problemResponse("An invalid field (validation)"),
      403: problemResponse("A truck device has no preferences of its own (forbidden)"),
      409: problemResponse(
        "displayName with an external identity provider (managed-by-issuer), or idempotency-in-progress",
      ),
      ...keyResponses,
    },
  },
  SCOPE.meWrite,
);

const EquipmentTruck = z
  .object({
    id: z.string(),
    unitNumber: z.string(),
    plate: z.string().nullable(),
    plateState: z.string().nullable(),
    vin: z.string().nullable(),
    inspectionDueOn: z.string().nullable(),
    registrationExpiresOn: z.string().nullable(),
    outOfService: z.boolean(),
    outOfServiceReason: z.string().nullable(),
  })
  .openapi("EquipmentTruck");
const EquipmentTrailer = EquipmentTruck.extend({ type: z.string() }).openapi("EquipmentTrailer");

const Equipment = z
  .object({
    truck: EquipmentTruck.nullable().openapi({ description: "Null: you are not seated in a truck" }),
    trailers: z.array(EquipmentTrailer).openapi({ description: "Front to back" }),
    defects: z.array(Defect).optional().openapi({
      description: "Open and scheduled defects on them, newest first (maintenance:read:self)",
    }),
    due: z.array(Due).optional().openapi({
      description: "Preventive maintenance due soon or overdue on them (maintenance:read:self)",
    }),
  })
  .openapi("Equipment");

const equipmentRoute = route(
  {
    method: "get",
    path: "/v1/me/equipment",
    operationId: "me.equipment",
    summary: "The truck you are in and its trailers",
    description:
      "For a driver, the truck they are seated in; for a truck device, its truck. With its trailers, open " +
      "defects (acknowledge each before driving) and maintenance due. No costs, owners or pay rates.",
    responses: { 200: { description: "Your equipment", content: json(Equipment) } },
  },
  SCOPE.meRead,
);

const HookById = z.object({ trailerId: idField }).strict();
const HookByUnit = z
  .object({
    unitNumber: singleLine(40),
    ownerName: optionalLine(200)
      .optional()
      .openapi({
        description:
          "Whose trailer it is, such as Landstar. Unit numbers are unique per owner, so the fleet's trailer 1234 " +
          "and Landstar's trailer 1234 are two trailers. Left out: the fleet's own by that number, else the only " +
          "trailer recorded by it.",
      }),
    ownership: z
      .enum(["carrier", "customer", "other"] satisfies (typeof TRAILER_OWNERSHIPS)[number][])
      .optional()
      .openapi({ description: "For a trailer not recorded yet: never the fleet's own" }),
    type: z.enum(TRAILER_TYPES).optional().openapi({ description: "For a trailer not recorded yet" }),
    plate: optionalLine(20).optional(),
    plateState: regionCode.optional(),
  })
  .strict();
const HookBody = z
  .object({
    trailers: z
      .array(z.union([HookById, HookByUnit]))
      .max(3)
      .openapi({
        description:
          "Every trailer on the truck after this, front to back; [] drops them all. Name one by trailerId, or by " +
          "unitNumber (with ownerName when it is not the fleet's). A unit number and owner nobody recorded is added, " +
          "with ownerName, ownership and type, for the office to check.",
      }),
    dropFacilityId: idField.optional().openapi({ description: "Where the trailers taken off were left" }),
  })
  .strict()
  .openapi("HookTrailers");

const Hooked = z
  .object({
    truckId: z.string(),
    trailerIds: z.array(z.string()),
    added: z.array(z.string()).openapi({ description: "Trailers recorded by this request" }),
  })
  .openapi("HookedTrailers");

const hookRoute = route(
  {
    method: "put",
    path: "/v1/me/equipment/trailers",
    operationId: "me.hookTrailers",
    summary: "Hook and drop trailers on your truck",
    description:
      "Writes the same hitch history the office does, credited to you. The truck's dispatched or in-transit " +
      "trip takes the new trailers, and keeps one picked for it until that is hooked or another is hooked in its " +
      "place; trips not dispatched yet that follow the truck (trailersFollowTruck) take them too. A trailer the records place on another truck is hooked anyway, and dispatch " +
      "is told (trailer.moved_by_driver). Refused: an archived trailer, or hooking one that is out of service " +
      "(409 asset-unavailable); one already on the truck may stay in the list. " +
      `Seats stay the office's. ${IDEMPOTENT}`,
    request: { body: { content: json(HookBody), required: true } },
    responses: {
      200: { description: "The truck's trailers now", content: json(Hooked) },
      400: problemResponse(
        "An invalid field, a new trailer without its owner and type, or a bare unit number that more than one " +
          "owner's trailer has (validation)",
      ),
      409: problemResponse(
        "Not seated in a truck (no-equipment); an archived trailer, or a newly hooked one out of service (asset-unavailable); " +
          "a trailer on another truck's trip under way (on-another-trip); or " +
          "idempotency-in-progress",
      ),
      ...keyResponses,
    },
  },
  SCOPE.assetsWriteSelf,
);

const AvailableQuery = z.object({
  unit: z.string().max(40).optional().openapi({ description: "The start of a unit number, case ignored" }),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
const Available = z
  .object({
    id: z.string(),
    unitNumber: z.string(),
    type: z.string(),
    ownership: z.string(),
    ownerName: z.string().nullable(),
    plate: z.string().nullable(),
    plateState: z.string().nullable(),
    droppedAt: z.string().datetime().nullable(),
    droppedFacilityId: z.string().nullable(),
  })
  .openapi("AvailableTrailer");

const availableRoute = route(
  {
    method: "get",
    path: "/v1/me/equipment/trailers/available",
    operationId: "me.availableTrailers",
    summary: "Find a trailer to hook",
    description:
      "The fleet's trailers not hooked to a truck, and other owners' trailers recorded before, with where each " +
      "was last dropped. Archived and out-of-service trailers are left out.",
    request: { query: AvailableQuery },
    responses: {
      200: { description: "Trailers", content: json(z.object({ items: z.array(Available) })) },
    },
  },
  SCOPE.assetsWriteSelf,
);

const signOutRoute = route(
  {
    method: "post",
    path: "/v1/me/sign-out-everywhere",
    operationId: "me.signOutEverywhere",
    summary: "Sign out of OllieFMS on every device",
    description:
      "Built-in sign-in only. Ends every session, refresh token and one-time link of yours, and removes your " +
      "push subscriptions, as `olliefms user sessions revoke` does. Access tokens already issued last until they expire (15 minutes by default). Truck " +
      "devices are not affected. With an external identity provider this route does not exist: sign out there.",
    responses: {
      200: {
        description: "What was ended",
        content: json(z.object({ sessions: z.number().int(), refreshTokens: z.number().int() })),
      },
      403: problemResponse("A truck device or a service account (forbidden)"),
    },
  },
  SCOPE.meWrite,
);

export const viewOfUnit = (row: {
  id: string;
  unitNumber: string;
  plate: string | null;
  plateState: string | null;
  vin: string | null;
  inspectionDueOn: string | null;
  registrationExpiresOn: string | null;
  outOfServiceAt: Date | null;
  outOfServiceReason: string | null;
}) => ({
  id: row.id,
  unitNumber: row.unitNumber,
  plate: row.plate,
  plateState: row.plateState,
  vin: row.vin,
  inspectionDueOn: row.inspectionDueOn,
  registrationExpiresOn: row.registrationExpiresOn,
  outOfService: row.outOfServiceAt !== null,
  outOfServiceReason: row.outOfServiceReason,
});

async function equipmentOf(db: Db, p: SignedIn) {
  return db.transaction(async (tx) => {
    const own = await ownEquipment(tx, p);
    if (!own.truckId)
      return {
        truck: null,
        trailers: [],
        ...(covers(p.scopes, SCOPE.maintenanceReadSelf) ? { defects: [], due: [] } : {}),
      };
    const [t] = await tx.select().from(truck).where(eq(truck.id, own.truckId));
    const rows = own.trailerIds.length
      ? await tx.select().from(trailer).where(inArray(trailer.id, own.trailerIds)).orderBy(asc(trailer.id))
      : [];
    const trailers = own.trailerIds.flatMap((id) => {
      const r = rows.find((x) => x.id === id);
      return r ? [{ ...viewOfUnit(r), type: r.type }] : [];
    });
    if (!covers(p.scopes, SCOPE.maintenanceReadSelf)) return { truck: t ? viewOfUnit(t) : null, trailers };
    const defects = await openDefectsOn(tx, [own.truckId], own.trailerIds);
    const today = await fleetToday(tx, new Date());
    const tunables = await tenantTunables(tx);
    const units = [own.truckId, ...own.trailerIds];
    const due = [];
    for (const unitId of (await featureOn(tx, "maintenance")) ? units : []) {
      for (const item of await dueItems(tx, { unitId }, today, tunables)) {
        if (item.state !== "ok") due.push(item);
      }
    }
    return {
      truck: t ? viewOfUnit(t) : null,
      trailers,
      defects: defects.map((d) => presentDefect(p, d) as z.infer<typeof Defect>),
      due: due as z.infer<typeof Due>[],
    };
  });
}

const deviceRefused = () => forbidden("A truck device has no preferences or account of its own");

export function mountMeRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(patchRoute, async (c) => {
    const p = caller(c);
    if (p.kind === "device") throw deviceRefused();
    const input = c.req.valid("json");
    if (input.displayName !== undefined && !deps.builtin) {
      throw new Problem(
        409,
        "managed-by-issuer",
        "Conflict",
        "Your name comes from your identity provider; change it there",
      );
    }
    const authority = authorityFor(deps, c, p, SCOPE.meWrite);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PATCH",
      "/v1/me",
      async (tx, current) => {
        const set: Partial<typeof principal.$inferInsert> = {};
        if (input.timeZone !== undefined) set.timeZone = input.timeZone;
        if (input.distanceUnit !== undefined) set.distanceUnit = input.distanceUnit;
        if (input.language !== undefined) set.language = input.language;
        if (input.displayName !== undefined) {
          if (current.kind !== "token" || current.issuer !== BUILTIN_ISSUER || current.label !== "user") {
            throw new Problem(409, "managed-by-issuer", "Conflict", "This account's name is not kept here");
          }
          await lockBuiltinUser(tx, current.subject);
          await renameBuiltinUser(tx, current.subject, input.displayName);
          set.displayName = input.displayName;
        }
        let displayName = current.displayName;
        if (Object.keys(set).length) {
          const [row] = await tx
            .update(principal)
            .set({ ...set, updatedAt: new Date() })
            .where(eq(principal.id, current.principalId))
            .returning({ displayName: principal.displayName });
          if (row) displayName = row.displayName;
        }
        return {
          status: 200,
          body: { id: current.principalId, displayName, preferences: await preferencesOf(tx, current) },
        };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as z.infer<typeof MeUpdated>, 200);
  });

  app.openapi(equipmentRoute, async (c) => {
    const p = caller(c);
    return c.json((await equipmentOf(deps.db, p)) as z.infer<typeof Equipment>, 200);
  });

  app.openapi(hookRoute, async (c) => {
    const p = caller(c);
    const input = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.assetsWriteSelf);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PUT",
      "/v1/me/equipment/trailers",
      async (tx, current) => ({
        status: 200,
        body: await hookOwnTrailers(
          tx,
          current,
          input.trailers as Parameters<typeof hookOwnTrailers>[2],
          input.dropFacilityId,
        ),
      }),
      authority.config,
      authority.current,
    );
    return c.json(body as z.infer<typeof Hooked>, 200);
  });

  app.openapi(availableRoute, async (c) => {
    const q = c.req.valid("query");
    const rows = await availableTrailers(deps.db, caller(c).principalId, q.unit, q.limit);
    return c.json(
      {
        items: rows.map((r) => ({
          ...r,
          droppedAt: r.droppedAt?.toISOString() ?? null,
        })),
      },
      200,
    );
  });

  // Built-in mode only (decision ME5): with an external identity provider
  // OllieFMS holds no session to end, and the route is not there.
  if (deps.builtin) {
    app.openapi(signOutRoute, async (c) => {
      const p = caller(c);
      if (p.kind !== "token" || p.label !== "user" || p.issuer !== BUILTIN_ISSUER) {
        throw forbidden("Only a person signed in with the built-in sign-in can do this");
      }
      const authority = authorityFor(deps, c, p, SCOPE.meWrite);
      const removed = await deps.db.transaction(async (tx) => {
        await authority.current(tx);
        return revokeUserCredentials(tx, p.subject);
      }, authority.config);
      return c.json({ sessions: removed.sessions, refreshTokens: removed.refreshTokens }, 200);
    });
  }
}
