import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { unavailableBuiltinCommands } from "../../src/cli/builtinCommands.js";
import { loadConfig } from "../../src/config.js";
import { BUILTIN_ROUTES } from "../../src/core/http/builtinRoutes.js";
import { builtinUserCommands } from "../../src/idp/cli/builtin.js";
import { FORWARDED_AUTH_ROUTES } from "../../src/idp/routes.js";
import { honoPath } from "../../src/policy/credentials.js";
import { stubApp } from "../helpers/stubApp.js";

// What the core knows of the built-in identity provider without loading it, so
// that external mode answers as it did when the module was always loaded. Each
// list here must be exactly what src/idp has.

const ENV = {
  DATABASE_URL: "postgres://u:p@h/db",
  AUTH_SECRET: "x".repeat(32),
  PUBLIC_BASE_URL: "https://fleet.example.com",
  RP_ID: "fleet.example.com",
  RP_ORIGIN: "https://fleet.example.com",
};

function externalStub() {
  return buildApp({
    db: null as never,
    config: loadConfig({ ...ENV, OIDC_ISSUER: "https://id.example.com" }),
    version: "test",
    eventBus: { subscribe: () => () => {} } as never,
    driverProfileIdFor: async () => null,
  });
}

const routesOf = (app: ReturnType<typeof buildApp>) =>
  new Set(app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`));

describe("the core's list of the built-in routes", () => {
  it("is every route the module mounts, and every sub-path it forwards", () => {
    const external = routesOf(externalStub());
    const mounted = [...routesOf(stubApp())].filter((r) => !external.has(r));
    const dispatcher = ["GET /v1/auth/*", "POST /v1/auth/*"];
    const expected = [
      ...mounted.filter((r) => !dispatcher.includes(r)),
      ...FORWARDED_AUTH_ROUTES.map((r) => `${r.method} /v1/auth/${r.sub}`),
    ];
    expect(mounted).toEqual(expect.arrayContaining(dispatcher));
    expect(BUILTIN_ROUTES.map((r) => `${r.method} ${honoPath(r.path)}`).sort()).toEqual(expected.sort());
  });

  it("declares the forwarded routes as the module does", () => {
    for (const route of FORWARDED_AUTH_ROUTES) {
      const listed = BUILTIN_ROUTES.find(
        (r) => r.method === route.method && r.path === `/v1/auth/${route.sub}`,
      );
      expect(listed, route.sub).toEqual({
        method: route.method,
        path: `/v1/auth/${route.sub}`,
        access: route.access,
        auth: route.auth,
      });
    }
  });
});

describe("the CLI's list of the built-in commands", () => {
  it("is the module's commands, with their help text", () => {
    const shape = (c: { name: string; synopsis: string; summary: string; builtinOnly?: boolean }) => ({
      name: c.name,
      synopsis: c.synopsis,
      summary: c.summary,
      builtinOnly: c.builtinOnly,
    });
    expect(unavailableBuiltinCommands.commands.map(shape)).toEqual(builtinUserCommands.commands.map(shape));
  });
});

describe("capabilities", () => {
  it("are the same as before the split, in both modes, and never idp.builtin", async () => {
    const of = async (app: ReturnType<typeof buildApp>) =>
      ((await (await app.request("/v1/system/version")).json()) as { capabilities: string[] }).capabilities;
    expect(await of(stubApp())).toEqual(["auth.device-credentials", "events.stream"]);
    expect(await of(externalStub())).toEqual(["auth.device-credentials", "auth.oidc", "events.stream"]);
  });
});
