import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Config, IdpConfig } from "../config.js";
import {
  declareRoute,
  demoKind,
  enterVisit,
  type PrincipalEnv,
  requestClientNetwork,
  startVisit,
  type TrustedProxies,
  type VisitorAccounts,
  visitAt,
} from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import { Csrf, originAllowed, unwantedPageFetch } from "./csrf.js";
import { errorPage } from "./errors.js";
import { type Branding, type Html, html, layout, leavingPage, pageResponse } from "./html.js";
import { idpCookieNames, readCookie } from "./idpSession.js";
import { lockOwners } from "./ownerProtection.js";
import type { Role } from "./roles.js";
import { createUserAccount } from "./users.js";

// Coming into a demo with one press, no password (docs/design/demo-company.md,
// DM11 to DM13). Two kinds of page, on two kinds of company:
//
// - the front door, a demo company made on the host: its pages offer the three
//   roles and make the visitor a company of their own, or lead back to the one
//   they have;
// - a visitor's own company: the way in from there, and its sign-in page's
//   three buttons (src/idp/pages.ts).
//
// Mounted only with DEMO_VISITOR_URL. Every other company answers as if they
// were not there: which one a request is for comes from its address, and what
// that company is from its row, read each time.

// Who a visitor may be, and the account each is.
export const VISITOR_ROLES = ["owner", "dispatcher", "driver"] as const satisfies Role[];
export type VisitorRole = (typeof VISITOR_ROLES)[number];
export const visitorUsername = (role: VisitorRole) => `demo-${role}`;

export const DEMO_PAGE = "/idp/demo";
export const DEMO_START_PATH = "/idp/demo/start";
export const DEMO_RETURN_PATH = "/idp/demo/return";
export const DEMO_ENTER_PATH = "/idp/demo/enter";
export const DEMO_PATHS = [
  { method: "GET", path: DEMO_PAGE },
  { method: "POST", path: DEMO_START_PATH },
  { method: "POST", path: DEMO_RETURN_PATH },
  { method: "GET", path: DEMO_ENTER_PATH },
] as const;

const VISIT_SECONDS = 7 * 24 * 3600;

const ACCOUNTS: Record<VisitorRole, { name: string; can: string }> = {
  owner: { name: "Olive Owner (sample)", can: "sees and does everything" },
  dispatcher: { name: "Dee Dispatcher (sample)", can: "plans loads and trucks" },
  driver: { name: "Marcus Bell (sample)", can: "drives truck 101" },
};
const LABELS: Record<VisitorRole, string> = { owner: "Owner", dispatcher: "Dispatcher", driver: "Driver" };

export const isVisitorRole = (value: string | null | undefined): value is VisitorRole =>
  (VISITOR_ROLES as readonly string[]).includes(value ?? "");

export const visitorAccounts = (config: Config, prepare: () => Promise<void>): VisitorAccounts => ({
  prepare,
  async make(tx) {
    await lockOwners(tx);
    const ids = {} as Record<VisitorRole, string>;
    for (const role of VISITOR_ROLES) {
      const { name } = ACCOUNTS[role];
      const user = await createUserAccount(tx, config, {
        username: visitorUsername(role),
        displayName: name,
        roles: [role],
      });
      ids[role] = user.id;
    }
    return { driverPrincipalId: ids.driver };
  },
});

export const roleButtons = (name: "role" = "role"): Html =>
  html`${VISITOR_ROLES.map(
    (role) =>
      html`<button type="submit" name="${name}" value="${role}">${LABELS[role]}<small>${ACCOUNTS[role].can}</small></button>\n`,
  )}`;

const NONE = {
  making: { say: "Your demo is being got ready. Please press again in half a minute.", status: 503 },
  full: { say: "Every demo is in use at the moment. Please try again in ten minutes.", status: 503 },
  theirs: {
    say: "People on your network have started several demos already. Please use one of those, or try again in half an hour.",
    status: 429,
  },
} as const;

// For people who came from an app store and never saw the operator's website.
export function demoPrivacy(config: Config): Html | "" {
  const url = config.demoVisitors?.privacyUrl;
  return url ? html`<p class="reference"><a href="${url}">Privacy policy</a></p>` : "";
}

const visitCookie = (secure: boolean) => `${secure ? "__Host-" : ""}olliefms-demo`;

export type DemoPagesDeps = {
  db: Db;
  config: Config;
  branding: Branding;
  proxies: TrustedProxies;
  // Signs the current company's account for this role in: the cookies, or null.
  signIn(role: VisitorRole, headers: Headers): Promise<string[] | null>;
};

export type DemoDoor = {
  kind(): Promise<"front-door" | "visitor" | null>;
  // The front door's three buttons, and a way back to a demo already begun.
  // said: the page says something above it already.
  frontDoor(headers: Headers, csrfToken: string, said?: boolean): Promise<Html>;
};

export function demoDoor({ db, config }: Pick<DemoPagesDeps, "db" | "config">): DemoDoor {
  return {
    kind: async () => (config.demoVisitors ? demoKind(db) : null),
    async frontDoor(headers, csrfToken, said = false) {
      const secure = (config.idp as IdpConfig).issuer.startsWith("https://");
      const slug = readCookie(headers, visitCookie(secure));
      const begun = await visitAt(db, slug);
      const token = html`<input type="hidden" name="csrf" value="${csrfToken}">`;
      const rules = html`<p class="reference">Everything in it is made up, and nothing is sent to anyone: no
email, no messages. Please don't put real names or papers in it. It is deleted a day after you last used it.
When all demos are taken, one left unused may end early to make room: after 30 minutes, or 10 if you only looked in,
and sooner on a network with more than three.</p>
${demoPrivacy(config)}`;
      if (!begun)
        return html`${slug && !said ? html`<p>The demo you started before has ended. You can start a new one.</p>\n` : ""}<p>Look around a sample trucking company, with trucks on the road. You get one of your own, to
change as you like. Who do you want to be?</p>
<form method="post" action="${DEMO_START_PATH}" class="roles">
${token}
${roleButtons()}</form>
${rules}`;
      return html`<p>Go on with the demo you started. Who do you want to be?</p>
<form method="post" action="${DEMO_RETURN_PATH}" class="roles">
${token}
${roleButtons()}</form>
<details>
<summary>Start over with a new one</summary>
<form method="post" action="${DEMO_START_PATH}" class="roles">
${token}
${roleButtons()}</form>
</details>
${rules}`;
    },
  };
}

export function mountDemoPages(app: OpenAPIHono<PrincipalEnv>, deps: DemoPagesDeps) {
  const { db, config, branding } = deps;
  if (!config.demoVisitors) return;
  for (const { method, path } of DEMO_PATHS) declareRoute(method, path, { kind: "public" });
  const door = demoDoor(deps);
  const csrf = new Csrf(config.authSecret);
  const issuer = () => (config.idp as IdpConfig).issuer;
  const cookies = () => idpCookieNames(issuer());
  const forbidden = (detail: string) => errorPage(branding, "forbidden", { detail });
  const nowhere = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  const notice = (title: string, body: Html, status: number, headers = new Headers()) =>
    pageResponse(layout(branding, title, body), { status, headers });

  const page = async (headers: Headers, message?: string, status = 200) => {
    const current = readCookie(headers, cookies().csrf);
    const fresh = !current || !/^[A-Za-z0-9_-]{43}$/.test(current);
    const value = fresh ? Csrf.newCookieValue() : current;
    const out = new Headers();
    if (fresh)
      out.append(
        "set-cookie",
        `${cookies().csrf}=${value}; Path=/; HttpOnly; SameSite=Lax${cookies().secure ? "; Secure" : ""}`,
      );
    const body = html`${message ? html`<p class="error" role="alert">${message}</p>\n` : ""}${await door.frontDoor(
      headers,
      csrf.preSessionToken(value),
      message !== undefined,
    )}`;
    return pageResponse(layout(branding, "Try the demo", body), { status, hasForm: true, headers: out });
  };

  app.get(DEMO_PAGE, async (c) => {
    if (unwantedPageFetch(c.req.raw.headers)) return forbidden("demo page: not a navigation");
    return (await door.kind()) === "front-door" ? page(c.req.raw.headers) : nowhere();
  });

  // The role a front door's form asks for, or the answer that refuses it.
  const asked = async (req: Request): Promise<{ role: VisitorRole } | { refusal: Response }> => {
    if ((await door.kind()) !== "front-door") return { refusal: nowhere() };
    if (!originAllowed(req.headers, new URL(issuer()).origin))
      return { refusal: forbidden("demo post: origin") };
    if (!/^application\/x-www-form-urlencoded/i.test(req.headers.get("content-type") ?? ""))
      return { refusal: errorPage(branding, "invalid_request", { detail: "demo post: not a form" }) };
    const form = new URLSearchParams(await req.text());
    if (!csrf.checkPreSession(readCookie(req.headers, cookies().csrf), form.get("csrf")))
      return { refusal: forbidden("demo post: csrf") };
    const role = form.get("role");
    if (!isVisitorRole(role))
      return { refusal: errorPage(branding, "invalid_request", { detail: "demo post: role" }) };
    return { role };
  };
  const enter = (baseUrl: string, role: VisitorRole, setCookies: string[] = []) =>
    leavingPage(branding, `${baseUrl.replace(/\/$/, "")}${DEMO_ENTER_PATH}?as=${role}`, setCookies);

  app.post(DEMO_START_PATH, async (c) => {
    const ask = await asked(c.req.raw);
    if ("refusal" in ask) return ask.refusal;
    const started = await startVisit(db, config, requestClientNetwork(c, deps.proxies));
    if ("none" in started) {
      const { say, status } = NONE[started.none];
      return page(c.req.raw.headers, say, status);
    }
    const { visit } = started;
    const { secure } = cookies();
    return enter(visit.baseUrl, ask.role, [
      `${visitCookie(secure)}=${visit.slug}; Max-Age=${VISIT_SECONDS}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`,
    ]);
  });

  app.post(DEMO_RETURN_PATH, async (c) => {
    const ask = await asked(c.req.raw);
    if ("refusal" in ask) return ask.refusal;
    const visit = await visitAt(db, readCookie(c.req.raw.headers, visitCookie(cookies().secure)));
    if (!visit) return page(c.req.raw.headers, "The demo you had is over. You can start a new one.");
    return enter(visit.baseUrl, ask.role);
  });

  app.get(DEMO_ENTER_PATH, async (c) => {
    if ((await door.kind()) !== "visitor") return nowhere();
    if (unwantedPageFetch(c.req.raw.headers)) return forbidden("demo entry: not a navigation");
    const role = c.req.query("as");
    if (!isVisitorRole(role)) return errorPage(branding, "invalid_request", { detail: "demo entry: role" });
    const signedIn = await deps.signIn(role, c.req.raw.headers);
    if (!signedIn)
      return notice(
        "Demo not available",
        html`<p>This part of the demo can't be opened any more. Start a new demo instead.</p>`,
        403,
      );
    await enterVisit(db);
    const office = config.officeAppUrl ?? `${config.publicBaseUrl.replace(/\/$/, "")}/sign-in`;
    const app = role === "driver" ? (config.driverAppUrl ?? office) : office;
    const headers = new Headers({
      // At /sign-in our apps start their own sign-in at once, in place of whoever they had.
      location: app,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
    for (const cookie of signedIn) headers.append("set-cookie", cookie);
    return new Response(null, { status: 303, headers });
  });
}
