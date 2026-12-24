import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Db } from "../../db/client.js";
import { featuresOff } from "../../features/store.js";
import { problemResponse } from "../../http/fields.js";
import { notFound } from "../../http/problems.js";
import { UUID_RE } from "../../ids.js";
import { classifyRoute } from "../../policy/credentials.js";
import { assertCoversTruckDevice } from "../../policy/devices.js";
import {
  DEFAULT_TABLET_SETTINGS,
  LOCATION_SECONDS,
  OFF_CHARGER_MODES,
  TABLET_FEATURES,
  TABLET_SETTING_NAMES,
  type TabletFeature,
  type TabletSettings,
  tabletSettings,
} from "../auth/deviceScopes.js";
import { type PrincipalEnv, requireScope, type SignedIn } from "../auth/principal.js";
import { SCOPE } from "../auth/scopes.js";
import {
  companyTabletSettings,
  patchCompanyTabletSettings,
  patchTruckTabletSettings,
  type TabletSettingsPatch,
  trucksWithOwnSettings,
  truckTabletSettings,
} from "../auth/tabletStore.js";
import { deviceWrite } from "./adminWrite.js";
import type { AppDeps } from "./deps.js";

// What a company lets its trucks' tablets do: its default for every truck, and
// a truck's own where it differs (docs/operations/truck-tablets.md).

const MEANS: Record<keyof TabletSettings, string> = {
  trip: "The truck's trips and loads, and marking arrivals and departures",
  checkCalls: "Check calls, with a new ETA",
  trailers: "Hooking and dropping trailers",
  hours: "Hours of service, for planning",
  permitBook: "The permits and insurance to show at an inspection",
  defects: "Reporting defects on the truck or a trailer, and what maintenance is due",
  inspections: "Pre-trip and post-trip inspection reports, signed by a driver seated in the truck",
  scaleTickets: "Entering scale tickets",
  photos: "Adding and reading documents: PODs, receipts, damage",
  locationSeconds: "Seconds between location points while the truck moves",
  locationOffCharger:
    "Location while the tablet is off its charger: normal, less (every locationOffChargerSeconds) or paused until " +
    "it is back on",
  locationOffChargerSeconds:
    "Seconds between points while the truck moves and the tablet is off its charger, where that is less",
};

const seconds = (name: keyof typeof LOCATION_SECONDS) =>
  z.number().int().min(LOCATION_SECONDS[name].min).max(LOCATION_SECONDS[name].max);
const FIELDS = {
  ...(Object.fromEntries(TABLET_FEATURES.map((name) => [name, z.boolean()])) as Record<
    TabletFeature,
    z.ZodBoolean
  >),
  locationSeconds: seconds("locationSeconds"),
  locationOffCharger: z.enum(OFF_CHARGER_MODES),
  locationOffChargerSeconds: seconds("locationOffChargerSeconds"),
};
const shape = <T extends z.ZodTypeAny>(field: (name: keyof TabletSettings) => T) =>
  Object.fromEntries(TABLET_SETTING_NAMES.map((name) => [name, field(name)]));

export const TabletSettingsView = z
  .object(shape((name) => FIELDS[name].openapi({ description: MEANS[name] })) as typeof FIELDS)
  .openapi("TabletSettings");
const Own = TabletSettingsView.partial().openapi("OwnTabletSettings", {
  description: "Only the settings chosen here",
});
const Patch = z
  .object(
    shape((name) =>
      FIELDS[name]
        .nullable()
        .optional()
        .openapi({ description: `${MEANS[name]}. null goes back to the default above it` }),
    ),
  )
  .strict()
  .openapi("TabletSettingsPatch");

const Company = z
  .object({
    settings: TabletSettingsView.openapi({ description: "What a truck with no settings of its own uses" }),
    own: Own,
    defaults: TabletSettingsView.openapi({ description: "What a setting nobody chose is" }),
    trucks: z
      .array(z.object({ truckId: z.string(), unitNumber: z.string(), own: Own }))
      .openapi({ description: "Trucks with values of their own, which a change here does not reach" }),
  })
  .openapi("CompanyTabletSettings");
const Truck = z
  .object({
    truckId: z.string(),
    settings: TabletSettingsView.openapi({ description: "What this truck's tablets use" }),
    own: Own,
    company: TabletSettingsView,
  })
  .openapi("TruckTabletSettings");

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const read = { kind: "scoped", scopes: [SCOPE.devicesRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.devicesWrite] } as const;
const params = z.object({ id: z.string() });
const EFFECT =
  "Counts from each tablet's next request: one asking for something switched off is answered 403 " +
  "tablet-feature-off. Setting a feature to anything but false needs every truck-device scope, as pairing a tablet does. " +
  "Audited.";
const refused = problemResponse("insufficient_scope naming the first scope missing, or a device (forbidden)");
const missing = problemResponse("No such truck (not-found)");

const getCompany = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/settings/truck-tablets",
    tags: ["devices"],
    operationId: "settings.truckTablets.get",
    summary: "What the company lets its trucks' tablets do",
    middleware: [requireScope(SCOPE.devicesRead)],
    responses: { 200: { description: "The company's settings", content: json(Company) } },
  }),
  read,
);
const patchCompany = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/settings/truck-tablets",
    tags: ["devices"],
    operationId: "settings.truckTablets.update",
    summary: "Change what the company lets its trucks' tablets do",
    description: `Changes the settings named. A truck with its own keeps it. ${EFFECT}`,
    middleware: [requireScope(SCOPE.devicesWrite)],
    request: { body: { content: json(Patch), required: true } },
    responses: {
      200: { description: "The company's settings, after the change", content: json(Company) },
      400: problemResponse("An unknown setting, or a value that is not allowed (validation)"),
      403: refused,
    },
  }),
  write,
);
const getTruck = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/trucks/{id}/tablet-settings",
    tags: ["devices"],
    operationId: "trucks.getTabletSettings",
    summary: "What one truck's tablets may do",
    middleware: [requireScope(SCOPE.devicesRead)],
    request: { params },
    responses: { 200: { description: "The truck's settings", content: json(Truck) }, 404: missing },
  }),
  read,
);
const patchTruck = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/trucks/{id}/tablet-settings",
    tags: ["devices"],
    operationId: "trucks.updateTabletSettings",
    summary: "Give one truck's tablets settings of their own",
    description: `Changes the settings named; null follows the company again. ${EFFECT}`,
    middleware: [requireScope(SCOPE.devicesWrite)],
    request: { params, body: { content: json(Patch), required: true } },
    responses: {
      200: { description: "The truck's settings, after the change", content: json(Truck) },
      400: problemResponse("An unknown setting, or a value that is not allowed (validation)"),
      403: refused,
      404: missing,
    },
  }),
  write,
);

// Switching a feature on, or handing it back to a default that may be on, gives
// every tablet under it that access. Switching off gives nothing.
function assertMaySet(p: SignedIn, patch: TabletSettingsPatch, prefix: string): void {
  if (TABLET_FEATURES.some((f) => patch[f] === true || patch[f] === null)) assertCoversTruckDevice(p, prefix);
}

const companyView = async (db: Pick<Db, "select">, own: Partial<TabletSettings>) => ({
  settings: tabletSettings(await featuresOff(db), own),
  own,
  defaults: DEFAULT_TABLET_SETTINGS,
  trucks: await trucksWithOwnSettings(db),
});

export function mountTabletSettings(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(getCompany, async (c) =>
    c.json(await companyView(deps.db, await companyTabletSettings(deps.db)), 200),
  );

  app.openapi(patchCompany, async (c) => {
    const patch = c.req.valid("json") as TabletSettingsPatch;
    const draft = { target: "company", detail: { changes: patch } as Record<string, unknown> };
    const own = await deviceWrite(c, deps, "tablet settings set", draft, async (tx, current) => {
      assertMaySet(current, patch, c.get("scopePrefix"));
      return patchCompanyTabletSettings(tx, patch);
    });
    return c.json(await companyView(deps.db, own), 200);
  });

  app.openapi(getTruck, async (c) => {
    const { id } = c.req.valid("param");
    const found = UUID_RE.test(id) ? await truckTabletSettings(deps.db, id.toLowerCase()) : undefined;
    if (!found) throw notFound("Truck not found");
    return c.json(found, 200);
  });

  app.openapi(patchTruck, async (c) => {
    const { id } = c.req.valid("param");
    const truckId = UUID_RE.test(id) ? id.toLowerCase() : null;
    const patch = c.req.valid("json") as TabletSettingsPatch;
    const draft = { target: truckId, detail: { truckId, changes: patch } as Record<string, unknown> };
    const after = await deviceWrite(c, deps, "tablet settings set", draft, async (tx, current) => {
      assertMaySet(current, patch, c.get("scopePrefix"));
      const out = truckId === null ? undefined : await patchTruckTabletSettings(tx, truckId, patch);
      if (!out) throw notFound("Truck not found");
      return out;
    });
    return c.json(after, 200);
  });
}
