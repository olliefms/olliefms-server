import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { font, PNG, png } from "../helpers/themeFiles.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
type Theme = {
  brand: { logo: string; icon?: string };
  font: { files: { src: string }[] };
};
type Shown = { brand: unknown; theme: Theme };
let t: TestApp;
let owner: H;
let dispatcher: H;

beforeAll(async () => {
  t = await testApp({});
  await createUser(t, { username: "th-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "th-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "th-owner")).headers;
  dispatcher = (await accessTokenFor(t, "th-dispatcher")).headers;
});
afterAll(async () => {
  await t?.stop();
});

const PATH = "/v1/system/brand/theme";
const put = (body: unknown, headers = owner, app = t.app) =>
  app.request(PATH, {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const FONT = font(200);
const whole = {
  theme: {
    format: 1,
    name: "Acme look",
    brand: { name: "Acme Freight", logo: "logo.png", icon: "logo.png" },
    font: { family: "Acme Sans", files: [{ src: "fonts/a.woff2", weight: "300 900" }] },
    radius: 4,
    density: "compact",
    navigation: "top",
  },
  files: { "logo.png": PNG.toString("base64"), "fonts/a.woff2": FONT.toString("base64") },
};
const shown = async (app = t.app) => (await (await app.request("/v1/brand")).json()) as Shown;

describe("a company's theme", () => {
  it("is stored whole, shown to anyone, and its files served for ever", async () => {
    expect((await shown()).theme).toBeNull();
    const res = await put(whole);
    expect(res.status, await res.clone().text()).toBe(200);
    const { theme, available } = (await res.json()) as { theme: Theme; available: boolean };
    expect(available).toBe(true);
    expect(theme.brand.logo).toMatch(/^\/brand\/theme\/[0-9a-f]{64}\.png$/);
    expect(theme.brand.icon).toBe(theme.brand.logo);
    expect(theme).toMatchObject({ radius: 4, navigation: "top", font: { files: [{ style: "normal" }] } });
    // Though this company has no name of its own yet.
    expect(await shown()).toEqual({ brand: null, theme, chrome: null });

    const file = await t.app.request(theme.font.files[0]?.src ?? "");
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("font/woff2");
    expect(file.headers.get("access-control-allow-origin")).toBe("*");
    expect(file.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(Buffer.from(await file.arrayBuffer()).equals(FONT)).toBe(true);
  });

  it("takes the old files away when it is replaced or removed", async () => {
    const before = (await shown()).theme;
    const next = png(2, 2);
    expect(
      (
        await put({
          theme: { format: 1, name: "Second", brand: { logo: "l" } },
          files: { l: next.toString("base64") },
        })
      ).status,
    ).toBe(200);
    expect((await t.app.request(before.brand.logo)).status).toBe(404);
    const after = (await shown()).theme;
    expect((await t.app.request(after.brand.logo)).status).toBe(200);
    expect((await t.app.request(PATH, { method: "DELETE", headers: owner })).status).toBe(204);
    expect((await shown()).theme).toBeNull();
    expect((await t.app.request(after.brand.logo)).status).toBe(404);
    const { rows } = await t.pool.query(
      "select command, result, detail from admin_audit where command like 'brand theme%' order by at",
    );
    expect(rows.map((r) => [r.command, r.result])).toEqual([
      ["brand theme set", "ok"],
      ["brand theme set", "ok"],
      ["brand theme remove", "ok"],
    ]);
  });

  it("shows a change at once, however often the page is asked for meanwhile", async () => {
    let saving = true;
    const asking = (async () => {
      while (saving) {
        await shown();
        // What is kept answers at once, and would never let anything else run.
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    try {
      for (const name of ["One", "Two", "Three", "Four"]) {
        await put({ theme: { format: 1, name }, files: {} });
        expect((await shown()).theme).toEqual({ format: 1, name });
      }
    } finally {
      saving = false;
      await asking;
    }
  });

  it("is refused whole when anything in it is wrong, and what was there stays", async () => {
    expect((await put(whole)).status).toBe(200);
    const kept = (await shown()).theme;
    const wrong: [string, unknown][] = [
      ["colors", { ...whole, theme: { ...whole.theme, colors: {} } }],
      ["markup", { ...whole, theme: { ...whole.theme, header: "<b>" } }],
      ["a missing file", { ...whole, files: {} }],
    ];
    for (const [what, body] of wrong) expect((await put(body)).status, what).toBe(400);
    expect((await shown()).theme).toEqual(kept);
  });

  it("is the administrator's to change", async () => {
    expect((await put(whole, dispatcher)).status).toBe(403);
    expect((await t.app.request(PATH, { headers: dispatcher })).status).toBe(403);
    expect((await put(whole, {})).status).toBe(401);
  });

  it("may be larger than other requests, up to its own limit", async () => {
    const four = [1, 2, 3, 4].map((i) => font(500 * 1024, i));
    const files = Object.fromEntries(four.map((f, i) => [`${i}`, f.toString("base64")]));
    const theme = {
      format: 1,
      name: "Large",
      font: { family: "Big", files: four.map((_, i) => ({ src: `${i}`, weight: `${i + 1}00` })) },
    };
    expect((await put({ theme, files })).status).toBe(200);
    expect((await put({ theme, files: { ...files, more: "A".repeat(3 * 1024 * 1024) } })).status).toBe(413);
  });
});

describe("a server that lets no company have one", () => {
  it("shows none, serves no files and takes none", async () => {
    const off = await testApp({ COMPANY_THEMES: "off" });
    try {
      await createUser(off, { username: "th-off", password: PASSWORD, roles: ["owner"] });
      const { headers } = await accessTokenFor(off, "th-off");
      const res = await put(whole, headers, off.app);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { type: string }).type).toContain("themes-off");
      expect((await shown(off.app)).theme).toBeNull();
      expect(await (await off.app.request(PATH, { headers })).json()).toEqual({
        available: false,
        theme: null,
        updatedAt: null,
      });
    } finally {
      await off.stop();
    }
  });
});
