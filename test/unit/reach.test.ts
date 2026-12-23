import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { mountActions, registerAction, resetRegistry } from "../../src/actions/registry.js";
import type { AppDeps } from "../../src/app.js";
import { DEFAULT_TABLET_SETTINGS } from "../../src/core/auth/deviceScopes.js";
import type { Principal, PrincipalEnv } from "../../src/core/auth/principal.js";
import { inReach, type PlainScope, type Reach, reachFilter, reachOf } from "../../src/core/auth/reach.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { problemHandler } from "../../src/http/problems.js";
import { fields, internal } from "../../src/policy/present.js";
import { ALLOW, deny, isDeny, type Policy } from "../../src/policy/types.js";

// A person's access token from another client, so it is not the same value as token().
const user = (scopes: Scope[], driverProfileId?: string): Principal => ({
  kind: "token",
  principalId: "p1",
  label: "user",
  issuer: "https://idp.example.test",
  subject: "u1",
  clientId: "fleet-mobile",
  displayName: "u1",
  scopes,
  ...(driverProfileId ? { driverProfileId } : {}),
  expiresAt: new Date(Date.now() + 60_000),
});
const token = (scopes: Scope[], driverProfileId?: string): Principal => ({
  kind: "token",
  principalId: "p1",
  label: "user",
  issuer: "https://idp.example.test",
  subject: "s1",
  clientId: "fleet-web",
  displayName: "u1",
  scopes,
  expiresAt: new Date(),
  ...(driverProfileId ? { driverProfileId } : {}),
});

const device = (scopes: Scope[], truckId: string): Principal => ({
  kind: "device",
  principalId: "d1",
  label: "device",
  deviceId: "d1",
  credentialId: "c1",
  truckId,
  displayName: "tablet",
  tablet: DEFAULT_TABLET_SETTINGS,
  scopes,
  expiresAt: new Date(),
});

describe("reachOf", () => {
  it("is all with the plain scope, with or without the :self form", () => {
    expect(reachOf(user([SCOPE.tripsRead]), SCOPE.tripsRead)).toEqual({ kind: "all" });
    expect(reachOf(token([SCOPE.tripsReadSelf, SCOPE.tripsRead], "dp1"), SCOPE.tripsRead)).toEqual({
      kind: "all",
    });
  });

  it("is own with only the :self scope, through the principal's driver profile", () => {
    for (const p of [user([SCOPE.tripsReadSelf], "dp1"), token([SCOPE.tripsReadSelf], "dp1")]) {
      expect(reachOf(p, SCOPE.tripsRead)).toEqual({ kind: "own", driverProfileId: "dp1", truckId: null });
    }
  });

  it("is own with no link for a :self holder who has no driver profile", () => {
    expect(reachOf(user([SCOPE.tripsReadSelf]), SCOPE.tripsRead)).toEqual({
      kind: "own",
      driverProfileId: null,
      truckId: null,
    });
  });

  it("is none with neither, whatever other scopes are held", () => {
    expect(reachOf(user([]), SCOPE.tripsRead)).toEqual({ kind: "none" });
    expect(reachOf(user([SCOPE.stopsReadSelf, SCOPE.tripsWrite], "dp1"), SCOPE.tripsRead)).toEqual({
      kind: "none",
    });
    expect(reachOf(user([SCOPE.usersWrite]), SCOPE.usersRead)).toEqual({ kind: "none" });
  });

  it("is none for the anonymous kind", () => {
    expect(reachOf({ kind: "anonymous" }, SCOPE.tripsRead)).toEqual({ kind: "none" });
  });

  it("is own through the truck for a device holding the :self scope, and nothing more", () => {
    const d = device([SCOPE.tripsReadSelf, SCOPE.stopsReadSelf], "t1");
    expect(reachOf(d, SCOPE.tripsRead)).toEqual({ kind: "own", driverProfileId: null, truckId: "t1" });
    expect(reachOf(d, SCOPE.checkCallsRead)).toEqual({ kind: "none" });
    const reach = reachOf(d, SCOPE.stopsRead);
    expect(inReach(reach, { driverProfileIds: ["dp1"], truckId: "t1" })).toBe(true);
    expect(inReach(reach, { driverProfileIds: ["dp1"], truckId: "t2" })).toBe(false);
    expect(
      reachFilter(reach, {
        all: () => "all",
        nothing: () => "nothing",
        driver: (id) => `driver ${id}`,
        truck: (id) => `truck ${id}`,
      }),
    ).toBe("truck t1");
  });

  it("refuses a :self scope passed as the plain one, which would read as all", () => {
    const self = SCOPE.tripsReadSelf as string as PlainScope;
    expect(() => reachOf(user([SCOPE.tripsReadSelf]), self)).toThrow(/plain scope/);
  });
});

const none = { driverProfileIds: [], truckId: null };

describe("own records", () => {
  const unlinked: Reach = { kind: "own", driverProfileId: null, truckId: null };

  it("match nothing without a link, records without an owner included", () => {
    expect(inReach(unlinked, none)).toBe(false);
    expect(inReach(unlinked, { driverProfileIds: [null], truckId: null })).toBe(false);
    expect(inReach(unlinked, { driverProfileIds: ["dp1"], truckId: "t1" })).toBe(false);
  });

  it("match the linked driver, either driver of a team", () => {
    const reach: Reach = { kind: "own", driverProfileId: "dp2", truckId: null };
    expect(inReach(reach, { driverProfileIds: ["dp1", "dp2"], truckId: null })).toBe(true);
    expect(inReach(reach, { driverProfileIds: ["dp1"], truckId: null })).toBe(false);
    expect(inReach(reach, { driverProfileIds: [null], truckId: null })).toBe(false);
  });

  it("match the linked truck", () => {
    const reach: Reach = { kind: "own", driverProfileId: null, truckId: "t1" };
    expect(inReach(reach, { driverProfileIds: [], truckId: "t1" })).toBe(true);
    expect(inReach(reach, { driverProfileIds: ["dp1"], truckId: "t2" })).toBe(false);
    expect(inReach(reach, none)).toBe(false);
  });

  it("are everything under all and nothing under none", () => {
    expect(inReach({ kind: "all" }, none)).toBe(true);
    expect(inReach({ kind: "none" }, { driverProfileIds: ["dp1"], truckId: "t1" })).toBe(false);
  });

  it("build a filter that matches nothing when there is no link", () => {
    const build = (reach: Reach) =>
      reachFilter(reach, {
        all: () => "all",
        nothing: () => "nothing",
        driver: (id) => `driver ${id}`,
        truck: (id) => `truck ${id}`,
      });
    expect(build({ kind: "all" })).toBe("all");
    expect(build({ kind: "none" })).toBe("nothing");
    expect(build(unlinked)).toBe("nothing");
    expect(build({ kind: "own", driverProfileId: "dp1", truckId: null })).toBe("driver dp1");
    expect(build({ kind: "own", driverProfileId: null, truckId: "t1" })).toBe("truck t1");
  });
});

// How a policy uses reach: the list is filtered, and one record out of reach is not found.
type Trip = { id: string; driverId: string | null };
type Filter = (row: Trip) => boolean;
const TRIPS: Trip[] = [
  { id: "mine", driverId: "dp1" },
  { id: "theirs", driverId: "dp2" },
  { id: "unassigned", driverId: null },
];
const owners = (row: Trip) => ({ driverProfileIds: [row.driverId], truckId: null });
const tripPolicy: Policy<Trip, Filter> = {
  listFilter: (p) => {
    const reach = reachOf(p, SCOPE.tripsRead);
    if (reach.kind === "none") return deny("Requires a trip read scope");
    return reachFilter<Filter>(reach, {
      all: () => () => true,
      nothing: () => () => false,
      driver: (id) => (row) => row.driverId === id,
      truck: () => () => false,
    });
  },
  canRead: (p, row) => inReach(reachOf(p, SCOPE.tripsRead), owners(row)),
  fieldMask: () => fields<Trip>()("id"),
  canAct: () => ALLOW,
};

const list = (p: Principal) => {
  const filter = tripPolicy.listFilter(p);
  return isDeny(filter) ? "refused" : TRIPS.filter(filter).map((t) => t.id);
};

describe("an example policy built on reach", () => {
  it("filters a list rather than refusing it", () => {
    expect(list(user([SCOPE.tripsRead]))).toEqual(["mine", "theirs", "unassigned"]);
    expect(list(user([SCOPE.tripsReadSelf], "dp1"))).toEqual(["mine"]);
    expect(list(user([SCOPE.tripsReadSelf]))).toEqual([]);
    expect(list(user([]))).toBe("refused");
  });

  describe("on a single record", () => {
    beforeAll(() => {
      resetRegistry();
      registerAction<Trip, Record<string, never>, unknown>({
        resource: "trips",
        name: "touch",
        scope: SCOPE.tripsReadSelf,
        summary: "Touch a trip",
        input: z.object({}),
        output: z.object({ id: z.string() }),
        mcp: { name: "touch_trip", description: "Touch a trip" },
        policy: tripPolicy,
        load: async (_ctx, id) => {
          const row = TRIPS.find((t) => t.id === id);
          return row ? internal(row) : null;
        },
        handler: async (_ctx, row) => row,
      });
    });
    afterAll(() => resetRegistry());

    const touch = async (p: Principal, id: string) => {
      const app = new OpenAPIHono<PrincipalEnv>();
      app.onError(problemHandler);
      app.use("*", async (c, next) => {
        c.set("principal", p);
        await next();
      });
      const db = { transaction: (run: (tx: unknown) => unknown) => run({}) };
      mountActions(app, { db } as unknown as AppDeps);
      const res = await app.request(`/v1/trips/${id}/touch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      return res.status;
    };

    it("is a 404 out of reach and a 200 within it", async () => {
      const driver = user([SCOPE.tripsReadSelf], "dp1");
      expect(await touch(driver, "mine")).toBe(200);
      expect(await touch(driver, "theirs")).toBe(404);
      expect(await touch(driver, "unassigned")).toBe(404);
      expect(await touch(user([SCOPE.tripsReadSelf]), "unassigned")).toBe(404);
      expect(await touch(user([SCOPE.tripsRead]), "theirs")).toBe(200);
    });
  });
});
