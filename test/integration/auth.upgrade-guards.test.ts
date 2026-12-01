import { betterAuth } from "better-auth";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FORWARDED_AUTH_ROUTES } from "../../src/app.js";
import { withMintedBy } from "../../src/auth/provenance.js";
import {
  account as accountTable,
  passkey as passkeyTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { uuidv7 } from "../../src/ids.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import { createSoftwarePasskey, passkeyChallengeCookie, registrationResponse } from "../helpers/webauthn.js";

// This server relies on behaviour inside better-auth that its types do not
// promise. These tests fail when an upgrade changes that behaviour.

const PASSWORD = "correct horse battery";
const ORIGIN = "http://localhost:3000";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function signedInUser(username: string) {
  const user = await createUser(t, { username, password: PASSWORD, roles: ["owner"] });
  const { headers, token } = await signInAs(t, username, PASSWORD);
  return { user, headers, token };
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  t.app.request(
    path,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    },
    from("127.0.0.1"),
  );

const sessionsOf = (userId: string) =>
  t.db
    .select({ token: sessionTable.token, scopes: sessionTable.scopes })
    .from(sessionTable)
    .where(eq(sessionTable.userId, userId));

// Every path the configured instance mounts. A new one is a new way in if the
// router ever forwards it, so a person has to read it and add it here.
const BETTER_AUTH_ENDPOINTS = [
  "GET /account-info",
  "GET|POST /callback/:id",
  "POST /change-email",
  "POST /change-password",
  "POST /delete-user",
  "GET /delete-user/callback",
  "GET /error",
  "POST /get-access-token",
  "GET|POST /get-session",
  "POST /is-username-available",
  "POST /link-social",
  "GET /list-accounts",
  "GET /list-sessions",
  "GET /ok",
  "POST /passkey/delete-passkey",
  "GET /passkey/generate-authenticate-options",
  "GET /passkey/generate-register-options",
  "GET /passkey/list-user-passkeys",
  "POST /passkey/update-passkey",
  "POST /passkey/verify-authentication",
  "POST /passkey/verify-registration",
  "POST /refresh-token",
  "POST /request-password-reset",
  "POST /reset-password",
  "GET /reset-password/:token",
  "POST /revoke-other-sessions",
  "POST /revoke-session",
  "POST /revoke-sessions",
  "POST /send-verification-email",
  "POST /sign-in/email",
  "POST /sign-in/social",
  "POST /sign-in/username",
  "POST /sign-out",
  "POST /sign-up/email",
  "POST /unlink-account",
  "POST /update-session",
  "POST /update-user",
  "GET /verify-email",
  "POST /verify-password",
];

type Endpoint = { path?: string; options?: { method?: string | string[] } };

const registeredEndpoints = () =>
  (Object.values(t.auth.api) as unknown as Endpoint[])
    .filter((e): e is Endpoint & { path: string } => typeof e.path === "string")
    .map((e) => `${[e.options?.method].flat().join("|")} ${e.path}`)
    .sort();

describe("better-auth endpoint surface", () => {
  it("is exactly the reviewed list", () => {
    expect(registeredEndpoints()).toEqual([...BETTER_AUTH_ENDPOINTS].sort());
  });

  it("still mounts every forwarded route under the method the allowlist names", () => {
    const mounted = new Set(
      BETTER_AUTH_ENDPOINTS.flatMap((line) => {
        const [methods = "", path = ""] = line.split(" ");
        return methods.split("|").map((method) => `${method} ${path.slice(1)}`);
      }),
    );
    for (const route of FORWARDED_AUTH_ROUTES) {
      expect(mounted, `${route.method} ${route.sub}`).toContain(`${route.method} ${route.sub}`);
    }
  });

  // The strongest statement of the allowlist: for everything not on it, the
  // better-auth handler is never called, whoever asks.
  it("never reaches better-auth for a path or method the router does not forward", async () => {
    const { headers } = await signedInUser("guard.surface");
    const handler = vi.spyOn(t.auth, "handler");
    const forwarded = new Set(FORWARDED_AUTH_ROUTES.map((r) => `${r.method} ${r.sub}`));
    let tried = 0;
    for (const line of BETTER_AUTH_ENDPOINTS) {
      const path = (line.split(" ")[1] ?? "").slice(1).replaceAll(/:[a-z]+/g, "x");
      for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        for (const sub of [path, `${path}/`]) {
          if (forwarded.has(`${method} ${sub}`)) continue;
          for (const caller of [headers, {}]) {
            const body = method === "GET" || method === "HEAD" ? {} : { body: "{}" };
            const res = await t.app.request(`/v1/auth/${sub}`, {
              method,
              headers: { "content-type": "application/json", origin: ORIGIN, ...caller },
              ...body,
            });
            expect([401, 403, 404], `${method} /v1/auth/${sub}`).toContain(res.status);
            tried += 1;
          }
        }
      }
    }
    expect(tried).toBeGreaterThan(BETTER_AUTH_ENDPOINTS.length);
    expect(handler).not.toHaveBeenCalled();
    // The spy does see a forwarded route, so the line above is not vacuous.
    expect((await t.app.request("/v1/auth/ok")).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

// The endpoints the removed api-key plugin mounted. No plugin registers them and
// the router forwards none of them.
describe("the removed api-key endpoints", () => {
  it.each(["create", "delete", "get", "list", "update"])(
    "/v1/auth/api-key/%s is 404 to a signed-in caller and never reaches better-auth",
    async (name) => {
      const { headers } = await signedInUser(`guard.removed.${name}`);
      const handler = vi.spyOn(t.auth, "handler");
      for (const method of ["GET", "POST"]) {
        const path = `/v1/auth/api-key/${name}`;
        const res = await t.app.request(path, {
          method,
          headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
          ...(method === "GET"
            ? {}
            : { body: JSON.stringify({ name: "wild", metadata: { scopes: ["*"] } }) }),
        });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/not-found" });
        expect((await t.app.request(path, { method })).status, `anonymous ${method} ${path}`).toBe(401);
      }
      expect(handler).not.toHaveBeenCalled();
    },
  );
});

// Registration straight on better-auth's handler, without this router's guard
// or its createSession strip.
async function registerOnHandler(token: string, extra: Record<string, unknown> = {}) {
  const base = `${ORIGIN}/v1/auth/passkey`;
  const headers = { authorization: `Bearer ${token}`, origin: ORIGIN };
  const options = await t.auth.handler(new Request(`${base}/generate-register-options`, { headers }));
  expect(options.status).toBe(200);
  const { challenge } = (await options.json()) as { challenge: string };
  const passkey = createSoftwarePasskey();
  const res = await t.auth.handler(
    new Request(`${base}/verify-registration`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", cookie: passkeyChallengeCookie(options) },
      body: JSON.stringify({ name: "key", response: registrationResponse(passkey, challenge), ...extra }),
    }),
  );
  expect(res.status, await res.clone().text()).toBe(200);
  return passkey;
}

// That the router issues no session for createSession is proved in
// auth.passkey-registration.test.ts. These two keep that proof meaningful.
describe("passkey verify-registration createSession", () => {
  // The router drops one field by name. A second field, or a renamed one, that
  // mints a session would pass straight through it.
  it("accepts only the body fields the strip was written against", () => {
    const body = t.auth.api.verifyPasskeyRegistration.options.body as unknown as {
      shape: Record<string, unknown>;
    };
    expect(Object.keys(body.shape).sort()).toEqual(["createSession", "name", "response"]);
  });

  it("still mints a session upstream, so the strip is what prevents it", async () => {
    const { user, token } = await signedInUser("guard.create.session");
    const before = await sessionsOf(user.id);
    await registerOnHandler(token, { createSession: true });
    expect(await sessionsOf(user.id)).toHaveLength(before.length + 1);
  });
});

// Written by better-auth 1.7.20, through this server's own instance, for a
// password used nowhere else.
const OLD_PASSWORD = "upgrade fixture throwaway 1.7.20";
const OLD_HASH =
  "865ad619782e5b9f1ebf0ce9560395c6:53f2e12e0bdd896ffb3ddd4689c876ecbe083ca339d05a7992704bbd9e52d891bebfd46604c049bcf362e2560bbcb834eee14e52384db6e8958d10e34919ec3b";
const HASH_SHAPE = /^[0-9a-f]{32}:[0-9a-f]{128}$/;

// Stored hashes are never rewritten. A changed format or changed scrypt
// parameters would lock every existing user out.
describe("passwords stored by the previous better-auth", () => {
  it("verify and sign in, on both sign-in paths", async () => {
    const user = await createUser(t, { username: "guard.old.hash", password: PASSWORD, roles: ["driver"] });
    await t.db
      .update(accountTable)
      .set({ password: OLD_HASH })
      .where(and(eq(accountTable.userId, user.id), eq(accountTable.providerId, "credential")));

    const { password } = await t.auth.$context;
    expect(await password.verify({ hash: OLD_HASH, password: OLD_PASSWORD })).toBe(true);
    expect(await password.verify({ hash: OLD_HASH, password: PASSWORD })).toBe(false);
    for (const path of ["/v1/auth/sign-in", "/v1/auth/sign-in/username"]) {
      const good = await post(path, { username: "guard.old.hash", password: OLD_PASSWORD });
      expect(good.status, path).toBe(200);
    }
    // Last, because a failure starts the account's backoff.
    const bad = await post("/v1/auth/sign-in", { username: "guard.old.hash", password: PASSWORD });
    expect(bad.status).toBe(401);
  });

  it("have the same shape and length limits as new ones", async () => {
    const { password } = await t.auth.$context;
    expect(OLD_HASH).toMatch(HASH_SHAPE);
    expect(await password.hash(PASSWORD)).toMatch(HASH_SHAPE);
    // The admin CLI enforces these two numbers on the passwords it sets.
    expect(password.config).toEqual({ minPasswordLength: 8, maxPasswordLength: 128 });
  });
});

// NULL scopes means unnarrowed, and a list narrows. A default on the column, or
// a client able to write it, would change what a session may do. Passkey sign-in
// is covered in auth.scopes.test.ts.
describe("bearer sessions from the forwarded sign-in routes", () => {
  it.each([
    ["sign-in/username", { username: "guard.bearer.username" }],
    ["sign-in/email", { email: "guard.bearer.email@local.invalid" }],
  ])("%s stores NULL scopes, even when the client sends some", async (sub, identifier) => {
    const username = `guard.bearer.${sub.split("/")[1]}`;
    const user = await createUser(t, { username, password: PASSWORD, roles: ["owner"] });
    const res = await post(`/v1/auth/${sub}`, {
      ...identifier,
      password: PASSWORD,
      scopes: ["me:read"],
      deviceSessionId: uuidv7(),
    });
    expect(res.status).toBe(200);
    // The signed form the bearer plugin hands to clients, then the raw token.
    const signed = res.headers.get("set-auth-token");
    const raw = ((await res.json()) as { token: string }).token;
    expect(signed).toEqual(expect.any(String));
    expect(await sessionsOf(user.id)).toEqual([{ token: raw, scopes: null }]);
    const [row] = await t.db
      .select({ deviceSessionId: sessionTable.deviceSessionId })
      .from(sessionTable)
      .where(eq(sessionTable.userId, user.id));
    expect(row?.deviceSessionId).toBeNull();
    for (const token of [signed, raw]) {
      const me = await t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });
      expect(me.status).toBe(200);
      expect(await me.json()).toMatchObject({ id: user.id, scopedDown: false });
    }
  });
});

// Device revoke finds the passkeys a device minted by this column. It is added
// to the plugin's schema object from outside, and a plugin that stopped reading
// that object would leave it NULL without an error.
describe("provenance stamping", () => {
  it("writes the current device on each passkey insert, never a client's value", async () => {
    const { user, token } = await signedInUser("guard.stamp.passkey");
    const forged = { mintedByDeviceSessionId: uuidv7() };
    const stampAfter = async (register: () => ReturnType<typeof registerOnHandler>) => {
      const passkey = await register();
      const [row] = await t.db
        .select({ minted: passkeyTable.mintedByDeviceSessionId, userId: passkeyTable.userId })
        .from(passkeyTable)
        .where(eq(passkeyTable.credentialID, passkey.id));
      expect(row?.userId).toBe(user.id);
      return row?.minted;
    };
    const [first, second] = [uuidv7(), uuidv7()];
    expect(await stampAfter(() => withMintedBy(first, () => registerOnHandler(token, forged)))).toBe(first);
    expect(await stampAfter(() => withMintedBy(second, () => registerOnHandler(token, forged)))).toBe(second);
    expect(await stampAfter(() => registerOnHandler(token, forged))).toBeNull();
  });
});

// Neither route is forwarded (see the endpoint surface above). This is the
// second lock: better-auth's own refusal, should a route ever be exposed or
// called from server code with a client's body.
describe("roles, extraScopes and status are not client input", () => {
  const privileged = { roles: ["owner"], extraScopes: ["users:write"], status: "disabled" };
  const stored = async (username: string) =>
    (
      await t.db
        .select({
          name: userTable.name,
          roles: userTable.roles,
          extraScopes: userTable.extraScopes,
          status: userTable.status,
        })
        .from(userTable)
        .where(eq(userTable.username, username))
    )[0];
  const signUp = (username: string) => ({
    body: {
      name: username,
      email: `${username}@example.test`,
      password: PASSWORD,
      username,
      ...privileged,
    } as never,
  });

  it("sign-up is disabled on the configured instance", async () => {
    await expect(t.auth.api.signUpEmail(signUp("guard.signup.off"))).rejects.toMatchObject({
      body: { code: "EMAIL_PASSWORD_SIGN_UP_DISABLED" },
    });
    expect(await stored("guard.signup.off")).toBeUndefined();
  });

  // Two locks hold here: better-auth puts the defaults on the row it would write,
  // and the database refuses that row, since sign-up writes no principal.
  it("sign-up would write the defaults, and cannot create a user, even if it were enabled", async () => {
    const drafted: Array<Record<string, unknown>> = [];
    const open = betterAuth({
      ...t.auth.options,
      logger: { disabled: true },
      emailAndPassword: { ...t.auth.options.emailAndPassword, enabled: true, disableSignUp: false },
      databaseHooks: {
        user: {
          create: {
            before: async (user) => {
              drafted.push(user);
            },
          },
        },
      },
    });
    await expect(open.api.signUpEmail(signUp("guard.signup.on"))).rejects.toThrow();
    expect(drafted).toMatchObject([{ roles: [], extraScopes: [], status: "active" }]);
    expect(await stored("guard.signup.on")).toBeUndefined();
  });

  it.each(Object.entries(privileged))("update-user refuses %s", async (field, value) => {
    const username = `guard.update.${field.toLowerCase()}`;
    await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
    const { headers } = await signInAs(t, username, PASSWORD);
    const update = (body: Record<string, unknown>) => t.auth.api.updateUser({ headers, body: body as never });
    await expect(update({ name: "changed", [field]: value })).rejects.toMatchObject({
      body: { code: "FIELD_NOT_ALLOWED" },
    });
    expect(await stored(username)).toEqual({
      name: username,
      roles: ["driver"],
      extraScopes: [],
      status: "active",
    });
    // The same call without the field works, so the refusal is about the field.
    await update({ name: "changed" });
    expect(await stored(username)).toMatchObject({ name: "changed", roles: ["driver"], status: "active" });
  });
});
