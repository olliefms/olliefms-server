import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Every other test calls app.request, which never touches @hono/node-server.
// The server hands the app its own Request objects and its own URL parsing, and
// the guards that read or rebuild a request have to hold on those too.

const PASSWORD = "correct horse battery";

let t: TestApp;
let server: ReturnType<typeof serve>;
let port: number;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "http.owner", password: PASSWORD, roles: ["owner"] });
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
const rawStatus = (path: string, headers: Record<string, string> = {}) =>
  new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });

describe("the server over real HTTP", () => {
  // A proxy that matches paths sees a backslash as an ordinary character. If the
  // server read it as a slash, a request could skip a per-path rule such as the
  // sign-in rate limit in nginx.conf.example.
  it("refuses a backslash in the path rather than reading it as a slash", async () => {
    expect(await rawStatus("/v1/system/health")).toBe(200);
    expect(await rawStatus("/v1\\system/health")).toBe(400);
    expect(await rawStatus("/v1/system\\health")).toBe(400);
  });

  // The same goes for a dot segment written with escapes: a proxy may match the
  // path as sent, while reading it as a URL walks up out of it.
  it("refuses an encoded dot segment in the path rather than walking up", async () => {
    expect(await rawStatus("/v1/tracking/%2e%2e/system/health")).toBe(400);
    expect(await rawStatus("/v1/tracking/.%2E/system/health")).toBe(400);
  });

  it("refuses a Host that makes no URL", async () => {
    expect(await rawStatus("/v1/system/health", { host: "999.1.1.1" })).toBe(400);
    expect(await rawStatus("/v1/system/health", { host: "fleet.example" })).toBe(200);
  });

  // A stream holds a subscriber and a heartbeat that re-checks the principal.
  // Only the real server reports that a client has gone away.
  it("releases an event stream when the client disconnects", async () => {
    const { token } = await accessTokenFor(t, "http.owner");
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

  it("caps an unauthenticated body, and answers a retired /v1/auth path 404 without reading it", async () => {
    const large = await post("/v1/devices/00000000-0000-7000-8000-000000000001/unlock", {
      secret: "x".repeat(70 * 1024),
    });
    expect(large.status).toBe(413);
    const retired = await post("/v1/auth/sign-in/username", {
      username: "http.owner",
      password: "x".repeat(2 * 1024 * 1024),
    });
    expect(retired.status).toBe(404);
  });
});
