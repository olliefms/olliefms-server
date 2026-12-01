import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { passkey as passkeyTable, session as sessionTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { createSoftwarePasskey, passkeyChallengeCookie, registrationResponse } from "../helpers/webauthn.js";

// Every other test calls app.request, which never touches @hono/node-server.
// The server hands the app its own Request objects and its own URL parsing, and
// the guards that read or rebuild a request have to hold on those too.

const PASSWORD = "correct horse battery";

let t: TestApp;
let server: ReturnType<typeof serve>;
let port: number;
let userId: string;

beforeAll(async () => {
  t = await testApp();
  userId = (await createUser(t, { username: "http.owner", password: PASSWORD, roles: ["owner"] })).id;
  port = await new Promise<number>((resolve) => {
    server = serve({ fetch: t.app.fetch, port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) =>
      resolve(info.port),
    );
  });
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await t.stop();
});

const url = (path: string) => `http://127.0.0.1:${port}${path}`;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url(path), {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:3000", ...headers },
    body: JSON.stringify(body),
  });

// fetch rewrites a backslash before sending it. This sends the path as written.
const rawStatus = (path: string) =>
  new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });

const sessions = async () =>
  (await t.db.select({ id: sessionTable.id }).from(sessionTable).where(eq(sessionTable.userId, userId)))
    .length;

describe("the server over real HTTP", () => {
  it("registers a passkey and issues no session for createSession", async () => {
    const signIn = await post("/v1/auth/sign-in", { username: "http.owner", password: PASSWORD });
    expect(signIn.status).toBe(200);
    const headers = { authorization: `Bearer ${((await signIn.json()) as { token: string }).token}` };
    const before = await sessions();
    const options = await fetch(url("/v1/auth/passkey/generate-register-options"), { headers });
    expect(options.status).toBe(200);
    const { challenge } = (await options.json()) as { challenge: string };
    const res = await post(
      "/v1/auth/passkey/verify-registration",
      {
        name: "laptop",
        createSession: true,
        response: registrationResponse(createSoftwarePasskey(), challenge),
      },
      { ...headers, cookie: passkeyChallengeCookie(options) },
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).not.toHaveProperty("session");
    expect(res.headers.get("set-auth-token")).toBeNull();
    expect(await sessions()).toBe(before);
    expect(
      await t.db.select({ id: passkeyTable.id }).from(passkeyTable).where(eq(passkeyTable.userId, userId)),
    ).toHaveLength(1);
  });

  // A proxy that matches paths sees a backslash as an ordinary character. If the
  // server read it as a slash, a request could skip a per-path rule such as the
  // sign-in rate limit in nginx.conf.example.
  it("refuses a backslash in the path rather than reading it as a slash", async () => {
    expect(await rawStatus("/v1/auth/ok")).toBe(200);
    expect(await rawStatus("/v1\\auth/ok")).toBe(400);
    expect(await rawStatus("/v1/auth\\ok")).toBe(400);
  });

  // A stream holds a subscriber and a heartbeat that re-checks the principal.
  // Only the real server reports that a client has gone away.
  it("releases an event stream when the client disconnects", async () => {
    const signIn = await post("/v1/auth/sign-in", { username: "http.owner", password: PASSWORD });
    const { token } = (await signIn.json()) as { token: string };
    const baseline = t.eventBus.subscriberCount();
    const client = new AbortController();
    const stream = await fetch(url("/v1/events/stream"), {
      headers: { authorization: `Bearer ${token}` },
      signal: client.signal,
    });
    expect(stream.status).toBe(200);
    await vi.waitFor(() => expect(t.eventBus.subscriberCount()).toBe(baseline + 1));
    client.abort();
    await vi.waitFor(() => expect(t.eventBus.subscriberCount()).toBe(baseline));
  });

  it("caps an unauthenticated auth body and leaves an unlisted auth path unreachable", async () => {
    const large = await post("/v1/auth/sign-in/username", {
      username: "http.owner",
      password: "x".repeat(70 * 1024),
    });
    expect(large.status).toBe(413);
    const signUp = await post("/v1/auth/sign-up/email", {
      name: "x",
      email: "x@example.test",
      password: PASSWORD,
    });
    expect(signUp.status).toBe(401);
  });
});
