import { existsSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { type Config, loadConfig } from "../../src/config.js";
import { driverProfileIdFor } from "../../src/drivers/store.js";
import { createAuthServer } from "../../src/idp/authServer.js";
import { findUser } from "../../src/idp/cli/accounts.js";
import { registerClient } from "../../src/idp/clients.js";
import { putCompanySignIn, removeCompanySignIn } from "../../src/idp/companySignIn/store.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { issueLink, type LinkPurpose } from "../../src/idp/links.js";
import { DEFAULT_TENANT_ID } from "../../src/tenancy/context.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { type CompanyProvider, companyProvider } from "../helpers/companyProvider.js";
import { createUser } from "../helpers/fixtures.js";
import { pkce } from "../helpers/oauth.js";

// The sign-in pages in Chrome, for what only a browser does: it holds every
// redirect after a form to the page's Content-Security-Policy. The client's
// address here forwards to another host, or from there into an app, as
// Cursor's does. GitHub's runners have Chrome; elsewhere the tests need
// CHROME_PATH or an installed Chrome, and are skipped without one.

const CHROME = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/opt/pw-browsers/chromium"].find(
  (path) => path && existsSync(path),
);
const PASSWORD = "correct horse battery";

const listen = (handler: RequestListener) =>
  new Promise<Server>((resolve) => {
    const server = createServer(handler).listen(0, "127.0.0.1", () => resolve(server));
  });
const portOf = (server: Server) => (server.address() as AddressInfo).port;

describe.skipIf(!CHROME && !process.env.CI)("the sign-in pages in Chrome", () => {
  let t: TestApp;
  let browser: Browser;
  let at: string;
  let client: string;
  let officeApp: string;
  let config: Config;
  let officeClient = "";
  let acme: CompanyProvider;
  const servers: Server[] = [];

  beforeAll(async () => {
    const arrival = await listen((req, res) => {
      if (req.url?.startsWith("/app")) {
        res.writeHead(302, { location: `someapp://callback${req.url.slice(4)}` }).end();
      } else {
        res.writeHead(200, { "content-type": "text/html" }).end("<h1>Arrived</h1>");
      }
    });
    const forwarder = await listen((req, res) => {
      res.writeHead(308, { location: `http://127.0.0.1:${portOf(arrival)}${req.url}` }).end();
    });
    client = `http://localhost:${portOf(forwarder)}`;
    // The office app: opened, it goes to sign in, and is signed in on the way back.
    const office = await listen((req, res) => {
      if (req.url?.startsWith("/callback")) {
        res.writeHead(200, { "content-type": "text/html" }).end("<h1>Arrived</h1>");
      } else {
        const query = new URLSearchParams({
          response_type: "code",
          client_id: officeClient,
          redirect_uri: `${officeApp}/callback`,
          scope: "openid olliefms:me:read",
          state: "s",
          code_challenge: pkce().challenge,
          code_challenge_method: "S256",
          resource: at,
        });
        res.writeHead(302, { location: `${at}/idp/oauth2/authorize?${query}` }).end();
      }
    });
    officeApp = `http://localhost:${portOf(office)}`;

    t = await testApp();
    await t.builtin?.prepare();
    await createUser(t, { username: "olive", password: PASSWORD, roles: ["owner"] });
    await createUser(t, { username: "dana", password: PASSWORD, roles: ["dispatcher"] });
    let app: ReturnType<typeof buildApp> | undefined;
    const server = serve({
      fetch: (req, env) => app?.fetch(req, env) ?? new Response(null, { status: 503 }),
      port: 0,
      hostname: "127.0.0.1",
    }) as Server;
    if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
    at = `http://localhost:${portOf(server)}`;
    servers.push(arrival, forwarder, office, server);
    config = loadConfig({
      DATABASE_URL: t.url,
      AUTH_SECRET: "t".repeat(40),
      PUBLIC_BASE_URL: at,
      RP_ID: "localhost",
      RATE_LIMIT: "off",
      HIGHWAY_MAP: "off",
      OFFICE_APP_URL: `${officeApp}/`,
      DRIVER_APP_URL: `${client}/driver`,
    });
    const authServer = createAuthServer(t.db, config);
    acme = await companyProvider({ issuer: "https://id.acme.test", clientId: "ollie", clientSecret: null });
    const builtin = createBuiltinAccounts({ db: t.db, config, authServer, fetchProvider: acme.fetch });
    await builtin.prepare();
    app = buildApp({
      db: t.db,
      builtin,
      config,
      version: "test",
      driverProfileIdFor: (id) => driverProfileIdFor(t.db, id),
      eventBus: t.eventBus,
      notificationBus: t.notificationBus,
    });
    browser = await chromium.launch(CHROME ? { executablePath: CHROME } : { channel: "chrome" });
  });
  afterAll(async () => {
    await browser?.close();
    for (const server of servers) server.close();
    await t?.stop();
  });

  // Signed in at the page, in a browser of its own, with every document asked
  // for and every complaint about the policy.
  async function signIn(clientId: string, path: string, who = "olive", scope = "olliefms:me:read") {
    const context = await browser.newContext();
    const page = await context.newPage();
    const asked: string[] = [];
    const complaints: string[] = [];
    const network = await context.newCDPSession(page);
    await network.send("Network.enable");
    network.on("Network.requestWillBeSent", (e) => {
      if (e.type === "Document") asked.push(e.request.url);
    });
    page.on("console", (message) => {
      if (message.text().includes("Content Security Policy")) complaints.push(message.text());
    });
    await page.goto(
      `${at}/idp/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: `${client}${path}`,
        scope: `openid ${scope}`,
        state: `"><b>;'`,
        code_challenge: pkce().challenge,
        code_challenge_method: "S256",
        resource: at,
      })}`,
    );
    await page.fill("#username", who);
    await page.fill("#password", PASSWORD);
    await page.click("button[type=submit]");
    return { page, asked, complaints };
  }
  const arrived = (page: Page) => page.getByRole("heading", { name: "Arrived" }).waitFor({ timeout: 10_000 });
  const register = (firstParty: boolean) =>
    t.db.transaction((tx) =>
      registerClient(tx, at, {
        name: "Forwarded",
        authMethod: "none",
        scopes: null,
        firstParty,
        redirectUris: [`${client}/cb`, `${client}/app`],
        postLogoutRedirectUris: [`${client}/bye`],
      }),
    );

  it.each([
    ["accept", "code"],
    ["deny", "error"],
  ])("reaches a client whose address forwards, on %s", async (press, answer) => {
    const { clientId } = await register(false);
    const { page, complaints } = await signIn(clientId, "/cb");
    await page.click(`button[value=${press}]`);
    await arrived(page);
    const landed = new URL(page.url());
    expect(landed.hostname).toBe("127.0.0.1");
    expect(landed.searchParams.get(answer)).toBeTruthy();
    expect(landed.searchParams.get("state")).toBe(`"><b>;'`);
    expect(complaints).toEqual([]);
    await page.context().close();
  });

  it("reaches an app that the client's address forwards to", async () => {
    const { clientId } = await register(false);
    const { page, asked, complaints } = await signIn(clientId, "/app");
    await page.click("button[value=accept]");
    await expect.poll(() => asked.at(-1), { timeout: 10_000 }).toMatch(/^someapp:\/\/callback\?code=/);
    // Without that app the page stays, with a way on.
    expect(await page.getByRole("link", { name: "Continue" }).getAttribute("href")).toContain(
      `${client}/app?code=`,
    );
    expect(complaints).toEqual([]);
    await page.context().close();
  });

  // Allowed before, for all its user holds of what it asks: no page to answer,
  // so the sign-in form itself ends at the client.
  it.each(["/cb", "/app"])(
    "reaches it from the sign-in form in a new window once allowed, at %s",
    async (path) => {
      const { clientId } = await register(false);
      // A dispatcher holds no users:read.
      const wide = "olliefms:me:read olliefms:users:read";
      const first = await signIn(clientId, "/cb", "dana", wide);
      await first.page.click("button[value=accept]");
      await arrived(first.page);
      await first.page.context().close();

      const { page, asked, complaints } = await signIn(clientId, path, "dana", wide);
      await expect
        .poll(() => asked.at(-1), { timeout: 10_000 })
        .toMatch(path === "/cb" ? /^http:\/\/127\.0\.0\.1:\d+\/cb\?code=/ : /^someapp:\/\/callback\?code=/);
      expect(complaints).toEqual([]);
      await page.context().close();
    },
  );

  it("reaches it with a refusal when the account may grant nothing asked for", async () => {
    const { clientId } = await register(true);
    const { page, complaints } = await signIn(clientId, "/cb", "dana", "olliefms:users:read");
    await arrived(page);
    expect(new URL(page.url()).searchParams.get("error")).toBe("access_denied");
    expect(complaints).toEqual([]);
    await page.context().close();
  });

  it("reaches it from the sign-in form and the sign-out form too", async () => {
    const { clientId } = await register(true);
    const { page, complaints } = await signIn(clientId, "/cb");
    await arrived(page);
    await page.goto(
      `${at}/idp/oauth2/end-session?${new URLSearchParams({
        client_id: clientId,
        post_logout_redirect_uri: `${client}/bye`,
      })}`,
    );
    await page.click("button[type=submit]");
    await arrived(page);
    expect(new URL(page.url()).pathname).toBe("/bye");
    expect(complaints).toEqual([]);
    await page.context().close();
  });

  const linkFor = async (username: string, purpose: LinkPurpose) => {
    const issued = await t.db.transaction(async (tx) => {
      const user = await findUser(tx, username, { lock: true });
      if (!user) throw new Error("no such user");
      return issueLink(tx, config, { user, purpose, ttlSeconds: 3600, createdBy: null });
    });
    return issued.url;
  };

  it("leads a new owner from the emailed link to the signed-in office app", async () => {
    const registered = await t.db.transaction((tx) =>
      registerClient(tx, at, {
        name: "Office",
        authMethod: "none",
        scopes: null,
        firstParty: true,
        redirectUris: [`${officeApp}/callback`],
        postLogoutRedirectUris: [],
      }),
    );
    officeClient = registered.clientId;
    await createUser(t, { username: "nora", password: PASSWORD, roles: ["owner"] });
    const url = await linkFor("nora", "password-reset");
    const page = await (await browser.newContext()).newPage();
    await page.goto(url);
    await page.getByText("For the account nora").waitFor();
    await page.fill("#password", "a first password");
    await page.fill("#confirm", "a first password");
    await page.click("#reset-submit");
    await page.getByText("Your password is set. Sign in with it.").waitFor();
    await page.getByRole("link", { name: "Sign in" }).click();
    await page.fill("#username", "nora");
    await page.fill("#password", "a first password");
    await page.click("button[type=submit]");
    await arrived(page);
    expect(new URL(page.url()).searchParams.get("code")).toBeTruthy();

    // The same link again, now used, and then the page without it.
    await page.goto("about:blank");
    await page.goto(url);
    await page.fill("#password", "another password");
    await page.fill("#confirm", "another password");
    await page.click("#reset-submit");
    await page.getByText("This link has expired, was already used").waitFor();
    const ways = async () =>
      Promise.all(
        ["Sign in", "Sign in as a driver"].map((name) =>
          page.getByRole("link", { name, exact: true }).getAttribute("href"),
        ),
      );
    expect(await ways()).toEqual([`${officeApp}/`, `${client}/driver`]);
    await page.goto(url.split("#")[0] ?? "");
    await page.getByText("Open that link again.").waitFor();
    expect(await ways()).toEqual([`${officeApp}/`, `${client}/driver`]);
    await page.context().close();
  });

  it("asks who it is on a computer where someone else is signed in", async () => {
    await createUser(t, { username: "shared", password: PASSWORD, roles: ["owner"] });
    await createUser(t, { username: "newcomer", password: PASSWORD, roles: ["dispatcher"] });
    const page = await (await browser.newContext()).newPage();
    await page.goto(`${officeApp}/`);
    await page.fill("#username", "shared");
    await page.fill("#password", PASSWORD);
    await page.click("button[type=submit]");
    await arrived(page);
    // Signed in: the app's next sign-in asks nothing.
    await page.goto(`${officeApp}/`);
    await arrived(page);
    await page.goto(await linkFor("newcomer", "password-reset"));
    await page.fill("#password", "a first password");
    await page.fill("#confirm", "a first password");
    await page.click("#reset-submit");
    await page.getByRole("link", { name: "Sign in" }).click();
    await page.waitForSelector("#username");
    // The page writes its own address, which picks an app and nothing else.
    for (const app of ["https://evil.example/", "__proto__"]) {
      await page.goto(`${at}/idp/account/done?purpose=password-reset&app=${encodeURIComponent(app)}`);
      expect(await page.locator("main a").count(), app).toBe(0);
    }
    await page.context().close();
  });

  it("goes to the company's own sign-in server and back, connecting an account on the way", async () => {
    const { clientId } = await register(true);
    const draft = () => ({ target: null, detail: {} });
    await t.db.transaction((tx) =>
      putCompanySignIn(
        tx,
        { key: null, tenantId: DEFAULT_TENANT_ID, localSignIn: true },
        {
          name: "Acme",
          issuer: acme.issuer,
          clientId: acme.clientId,
          clientSecret: null,
          enabled: true,
          required: false,
          matchEmail: true,
          recheckDays: 7,
          appsScope: null,
        },
        draft(),
      ),
    );
    const visit = async (path: string) => {
      const context = await browser.newContext();
      // Another site, where the person presses a link once they are signed in.
      await context.route(`${acme.issuer}/**`, (route) => {
        const back = acme.signIn(route.request().url(), { sub: "u-olive", preferred_username: "olive.o" });
        const body = `<a href="${back.replaceAll("&", "&amp;")}">Yes, it's me</a>`;
        return route.fulfill({ contentType: "text/html", body });
      });
      const page = await context.newPage();
      const complaints: string[] = [];
      page.on("console", (message) => {
        if (message.text().includes("Content Security Policy")) complaints.push(message.text());
      });
      await page.goto(
        `${at}/idp/oauth2/authorize?${new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: `${client}${path}`,
          scope: "openid olliefms:me:read",
          state: "s",
          code_challenge: pkce().challenge,
          code_challenge_method: "S256",
          resource: at,
        })}`,
      );
      const shoot = async (name: string) => {
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
      };
      await shoot("sign-in");
      expect(await page.locator("#username").isVisible()).toBe(false);
      await page.getByRole("button", { name: "Sign in with Acme" }).click();
      await page.getByRole("link", { name: "Yes, it's me" }).click();
      return { page, complaints, shoot };
    };
    try {
      const first = await visit("/cb");
      await first.page.getByText("olive.o").waitFor();
      await first.shoot("connect");
      await first.page.fill("#username", "olive");
      await first.page.fill("#password", PASSWORD);
      await first.page.getByRole("button", { name: "Connect and sign in" }).click();
      await arrived(first.page);
      expect(new URL(first.page.url()).searchParams.get("code")).toBeTruthy();
      expect(first.complaints).toEqual([]);
      await first.page.context().close();

      const next = await visit("/cb");
      await arrived(next.page);
      expect(new URL(next.page.url()).searchParams.get("code")).toBeTruthy();
      expect(next.complaints).toEqual([]);
      await next.page.context().close();
    } finally {
      await t.db.transaction((tx) => removeCompanySignIn(tx, draft()));
    }
  });

  it("leads a driver to the driver app", async () => {
    await createUser(t, { username: "dev", password: PASSWORD, roles: ["driver"] });
    const page = await (await browser.newContext()).newPage();
    await page.goto(await linkFor("dev", "password-reset"));
    await page.fill("#password", "a first password");
    await page.fill("#confirm", "a first password");
    await page.click("#reset-submit");
    await page.getByRole("link", { name: "Sign in" }).click();
    await arrived(page);
    expect(new URL(page.url()).pathname).toBe("/driver");
    await page.context().close();
  });
});
