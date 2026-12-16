import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { allScopes, isScope } from "../../src/core/auth/scopes.js";
import { coreCommands } from "../../src/core/cli/core.js";
import { builtinCli } from "../../src/idp/index.js";
import { roleScopes } from "../../src/idp/roles.js";
import { defineModule, MODULE_API_VERSION, setting } from "../../src/module-api/index.js";
import { registerModuleCatalogs } from "../../src/modules/catalogs.js";
import { checkModule, checkTogether, RESERVED_NAMES, subscribes } from "../../src/modules/manifest.js";
import { secretBox } from "../../src/modules/secrets.js";
import { satisfies } from "../../src/modules/semver.js";
import { checkSettings, jsonSchemaOf, withDefaults } from "../../src/modules/settings.js";
import {
  isNotificationType,
  notificationType,
  notificationTypeNames,
} from "../../src/notifications/catalog.js";

const base = {
  name: "sample",
  title: "Sample",
  publisher: "test",
  version: "1.0.0",
  license: "MIT",
  coreApi: `^${MODULE_API_VERSION}`,
};
const exported = (def: Record<string, unknown>) => ({ default: { moduleApi: MODULE_API_VERSION, ...def } });

describe("semver ranges", () => {
  it.each([
    ["0.1.0", "^0.1.0", true],
    ["0.1.5", "^0.1.0", true],
    ["0.2.0", "^0.1.0", false],
    ["1.4.0", "^1.2.0", true],
    ["2.0.0", "^1.2.0", false],
    ["0.0.3", "^0.0.2", false],
    ["1.2.9", "~1.2.3", true],
    ["1.3.0", "~1.2.3", false],
    ["1.2.3", "1.2.3", true],
    ["1.2.4", "1.2.3", false],
    ["1.2.3", ">=1.0.0", false],
    ["1.2", "^1.0.0", false],
  ])("%s in %s: %s", (version, range, expected) => {
    expect(satisfies(version, range)).toBe(expected);
  });
});

describe("module definitions", () => {
  it("accepts what defineModule makes", () => {
    const m = checkModule("x", {
      default: defineModule({ ...base, settings: { k: setting.string({ secret: true }) } }),
    });
    expect(m).toMatchObject({ schema: "mod_sample", secretFields: ["k"] });
  });

  it.each([
    [{ ...base, name: "Bad-Name" }, "name"],
    [{ ...base, name: "module" }, "reserved"],
    [{ ...base, coreApi: "^9.0.0" }, "this server provides"],
    [{ ...base, coreApi: "latest" }, "coreApi"],
    [{ ...base, version: "one" }, "version"],
    [{ ...base, migrations: "relative/path" }, "absolute"],
    [{ ...base, extra: true }, "invalid definition"],
    [{ ...base, settings: { n: { type: "integer", secret: true } } }, "only a string setting can be secret"],
    [{ ...base, settings: { s: { type: "string", secret: true, default: "x" } } }, "no default"],
    [{ ...base, settings: { e: { type: "enum", values: ["a"], default: "b" } } }, "not one of its values"],
    [{ ...base, events: { types: ["Trip"], handle() {} } }, "event type"],
    [{ ...base, events: { types: ["trip.*"] } }, "events.handle"],
    [
      {
        ...base,
        jobs: [
          { kind: "a", lane: "default", run() {} },
          { kind: "a", lane: "default", run() {} },
        ],
      },
      "declared twice",
    ],
    [{ ...base, jobs: [{ kind: "a", lane: "geocode", run() {} }] }, "jobs.0.lane"],
  ])("refuses %j", (def, message) => {
    expect(() => checkModule("src", exported(def))).toThrow(message);
  });

  it("refuses a package with no module, and two modules with one name", () => {
    expect(() => checkModule("pkg", { other: 1 })).toThrow("exports no module");
    const a = checkModule("a", exported(base));
    const b = checkModule("b", exported(base));
    expect(() => checkTogether([a, b])).toThrow("also taken by a");
  });

  it("reserves the first word of every core CLI command", () => {
    const words = [...coreCommands.commands, ...builtinCli.commands.commands].map(
      (c) => c.name.split(" ")[0],
    );
    for (const word of new Set(words)) {
      if (/^[a-z][a-z0-9_]*$/.test(word ?? "")) expect(RESERVED_NAMES.has(word as string), word).toBe(true);
    }
  });

  it("matches event types exactly, by prefix or all", () => {
    expect(subscribes(["trip.*"], "trip.dispatched")).toBe(true);
    expect(subscribes(["trip.*"], "trips.x")).toBe(false);
    expect(subscribes(["trip.created"], "trip.created")).toBe(true);
    expect(subscribes(["trip.created"], "trip.created2")).toBe(false);
    expect(subscribes(["*"], "anything")).toBe(true);
  });
});

describe("module catalogs", () => {
  const note = { title: () => "t", body: () => "b", path: () => "/" };
  const refused = (def: Record<string, unknown>) => () => checkModule("x", exported({ ...base, ...def }));

  it("accepts its own scopes, event kinds and notification types", () => {
    const m = checkModule(
      "x",
      exported({
        ...base,
        scopes: {
          "sample.widgets:read": { description: "Read widgets", defaultRoles: ["dispatcher"] },
          "sample.widgets:read:self": { description: "Read own widgets" },
        },
        eventKinds: { "sample.widget": { readScope: "sample.widgets:read" } },
        notificationTypes: {
          "sample.widget.ready": { scopes: ["sample.widgets:read", "trips:read"], ...note },
        },
      }),
    );
    expect(Object.keys(m.def.scopes ?? {})).toHaveLength(2);
  });

  it.each([
    [
      { scopes: { "other.widgets:read": { description: "d" } } },
      "scope other.widgets:read must start with sample.",
    ],
    [{ scopes: { "sample.widgets": { description: "d" } } }, "is not a scope name"],
    [{ scopes: { "sample.w:read": { description: "d", defaultRoles: ["Owner!"] } } }, "is not a role name"],
    [
      { eventKinds: { "sample.widget": { readScope: "other.widgets:read" } } },
      "neither its own scope nor a core one",
    ],
    [{ eventKinds: { widget: { readScope: "trips:read" } } }, "is not an event kind"],
    [
      { eventKinds: { "other.widget": { readScope: "trips:read" } } },
      "event kind other.widget must start with",
    ],
    [{ notificationTypes: { "sample.ready": { scopes: ["nope:read"], ...note } } }, "neither its own scope"],
    [
      { notificationTypes: { "trip.dispatched": { scopes: ["trips:read"], ...note } } },
      "must start with sample.",
    ],
  ])("refuses %j", (def, message) => {
    expect(refused(def)).toThrow(message);
  });

  it("gives a module's scopes to the owner and the roles it names, and adds its types", () => {
    const m = checkModule(
      "x",
      exported({
        ...base,
        name: "catalogued",
        scopes: {
          "catalogued.things:read": { description: "Read things", defaultRoles: ["safety", "nobody"] },
        },
        eventKinds: { "catalogued.thing": { readScope: "catalogued.things:read" } },
        notificationTypes: {
          "catalogued.ready": {
            scopes: ["catalogued.things:read"],
            ...note,
            title: () => {
              throw new Error("bug");
            },
          },
        },
      }),
    );
    registerModuleCatalogs([m]);
    registerModuleCatalogs([m]);
    expect(isScope("catalogued.things:read")).toBe(true);
    expect(allScopes().at(-1)).toBe("catalogued.things:read");
    expect(roleScopes("owner")).toContain("catalogued.things:read");
    expect(roleScopes("safety")).toContain("catalogued.things:read");
    expect(roleScopes("dispatcher")).not.toContain("catalogued.things:read");
    expect(roleScopes("nobody")).toEqual([]);
    expect(isNotificationType("catalogued.ready")).toBe(true);
    expect(notificationTypeNames().at(-1)).toBe("catalogued.ready");
    // A module's bug in its text never stops a delivery.
    expect(notificationType("catalogued.ready")?.title({})).toBe("catalogued.ready");
    expect(notificationType("catalogued.ready")?.webhook).toBe(true);
  });
});

describe("module settings", () => {
  const fields = {
    name: setting.string({ required: true, maxLength: 5 }),
    size: setting.integer({ minimum: 1, maximum: 3, default: 2 }),
    mode: setting.enum(["a", "b"]),
    token: setting.string({ secret: true, required: true }),
  };

  it("publishes JSON Schema with secrets write-only", () => {
    expect(jsonSchemaOf(fields)).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["name", "token"],
      properties: {
        name: { type: "string", maxLength: 5 },
        size: { type: "integer", default: 2, minimum: 1, maximum: 3 },
        mode: { type: "string", enum: ["a", "b"] },
        token: { type: "string", writeOnly: true },
      },
    });
  });

  it("checks a whole set, keeping secrets left out", () => {
    expect(checkSettings(fields, { name: "ab", token: "t" }, new Set())).toEqual({
      change: { values: { name: "ab" }, secrets: { token: "t" } },
    });
    expect(checkSettings(fields, { name: "ab" }, new Set(["token"]))).toEqual({
      change: { values: { name: "ab" }, secrets: {} },
    });
    const bad = checkSettings(
      fields,
      { name: "toolong", size: 9, mode: "c", token: null, x: 1 },
      new Set(["token"]),
    );
    expect("problems" in bad && bad.problems.map((p) => p.path).sort()).toEqual([
      "mode",
      "name",
      "size",
      "token",
      "x",
    ]);
  });

  it("fills defaults for the module's code", () => {
    expect(withDefaults(fields, { name: "n" })).toEqual({ name: "n", size: 2 });
  });
});

describe("module secrets", () => {
  it("round-trips, and refuses another module's or field's ciphertext", () => {
    const box = secretBox(randomBytes(32));
    const sealed = box.seal("hello", "token", "s3cret");
    expect(sealed).not.toContain("s3cret");
    expect(box.open("hello", "token", sealed)).toBe("s3cret");
    expect(() => box.open("other", "token", sealed)).toThrow("does not decrypt");
    expect(() => box.open("hello", "other", sealed)).toThrow("does not decrypt");
    expect(() => secretBox(randomBytes(32)).open("hello", "token", sealed)).toThrow("does not decrypt");
  });
});

describe("module settings in the environment", () => {
  const env = {
    DATABASE_URL: "postgres://u:p@localhost/db",
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:3000",
    RP_ID: "localhost",
  };

  it("defaults to no modules and no key", () => {
    expect(loadConfig(env).modules).toEqual({ sources: [], secretKey: null });
  });

  it("reads the list and the key", () => {
    const key = randomBytes(32).toString("base64");
    const c = loadConfig({ ...env, OLLIE_MODULES: "@acme/qbo, /opt/mods/edi", MODULES_SECRET_KEY: key });
    expect(c.modules.sources).toEqual(["@acme/qbo", "/opt/mods/edi"]);
    expect(c.modules.secretKey?.toString("base64")).toBe(key);
  });

  it.each([
    [{ OLLIE_MODULES: "a,a" }, "twice"],
    [{ MODULES_SECRET_KEY: "short" }, "MODULES_SECRET_KEY"],
    [{ MODULES_SECRET_KEY: randomBytes(16).toString("base64") }, "32 random bytes"],
  ])("refuses %j", (extra, message) => {
    expect(() => loadConfig({ ...env, ...extra })).toThrow(message);
  });
});
