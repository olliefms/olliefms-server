import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminAudit, setTenantSetting } from "../../src/db/schema/index.js";
import { asSystem, DEFAULT_TENANT_ID, setFallbackTenant } from "../../src/tenancy/context.js";
import { createTenant } from "../../src/tenancy/store.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
let t: TestApp;
let owner: H;
let dispatcher: H;

beforeAll(async () => {
  t = await testApp({});
  await createUser(t, { username: "ch-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "ch-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "ch-owner")).headers;
  dispatcher = (await accessTokenFor(t, "ch-dispatcher")).headers;
});
afterAll(async () => {
  await t?.stop();
});

const PATH = "/v1/settings/chrome";
const MODULE = "/extensions/acme/2/chrome.json";
const get = (headers = owner) => t.app.request(PATH, { headers });
const patch = (body: unknown, headers = owner) =>
  t.app.request(PATH, {
    method: "PATCH",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const shown = async () => ((await (await t.app.request("/v1/brand")).json()) as { chrome: unknown }).chrome;
const store = (value: unknown) => t.db.transaction((tx) => setTenantSetting(tx, "chrome", value));

describe("a company's chrome module", () => {
  it("is none until the operator names one, and no administrator can", async () => {
    expect(await (await get()).json()).toEqual({ chrome: null });
    const res = await patch({ on: true });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { type: string }).type).toContain("no-chrome");
    expect((await patch({ on: true, path: MODULE })).status).toBe(400);
    expect(await shown()).toBeNull();
  });

  it("is switched off and on by an administrator only", async () => {
    await store({ path: MODULE, on: true });
    expect((await get(dispatcher)).status).toBe(403);
    expect((await patch({ on: false }, dispatcher)).status).toBe(403);
    expect(await (await patch({ on: false })).json()).toEqual({ chrome: { path: MODULE, on: false } });
    expect(await shown()).toBeNull();
    expect((await patch({ on: true })).status).toBe(200);
    expect(await shown()).toBe(MODULE);
    const rows = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "tenant chrome switch"));
    expect(rows.map((r) => (r.detail as { on: boolean }).on)).toEqual(expect.arrayContaining([true, false]));
  });

  it("shows nothing of a stored path that isn't one", async () => {
    await store({ path: "https://evil.example.com/chrome.json", on: true });
    expect(await (await get()).json()).toEqual({ chrome: null });
  });

  it("is set and taken away from the host, for one company alone", async () => {
    await store({ path: MODULE, on: false });
    await asSystem(() => createTenant(t.db, { slug: "other", name: "Other" }));
    const run = async (...argv: string[]) => {
      try {
        return await cli(t, ["--tenant", "other", "tenant", "chrome", ...argv]);
      } finally {
        setFallbackTenant(DEFAULT_TENANT_ID);
      }
    };
    const now = async () => (await run("show", "--json")).json().chrome;
    for (const path of [
      "/themes/a/chrome.json",
      "/extensions/chrome.json",
      "/extensions/../x/chrome.json",
      "/extensions/a//chrome.json",
      "/extensions/a%2f/chrome.json",
      "//extensions/a/chrome.json",
      "/extensions/a/index.html",
    ])
      expect((await run("set", path)).code, path).not.toBe(0);
    expect(await now()).toBeNull();
    expect((await run("set", "/extensions/other/1/chrome.json")).code).toBe(0);
    expect(await now()).toEqual({ path: "/extensions/other/1/chrome.json", on: true });
    expect(await (await get()).json()).toEqual({ chrome: { path: MODULE, on: false } });
    // A new version doesn't undo what the company's administrators chose.
    expect((await cli(t, ["tenant", "chrome", "set", "/extensions/acme/3/chrome.json"])).code).toBe(0);
    expect(await (await get()).json()).toEqual({
      chrome: { path: "/extensions/acme/3/chrome.json", on: false },
    });
    expect((await run("remove")).code).toBe(0);
    expect(await now()).toBeNull();
    expect((await run("remove")).code).toBe(0);
  });
});
