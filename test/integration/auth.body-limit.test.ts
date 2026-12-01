import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUTHENTICATED_BODY_MAX, UNAUTHENTICATED_AUTH_BODY_MAX } from "../../src/app.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

let t: TestApp;
let userId: string;
let headers: Record<string, string>;
beforeAll(async () => {
  t = await testApp();
  userId = (
    await createUser(t, { username: "r10.body", password: "correct horse battery", roles: ["driver"] })
  ).id;
  headers = (await accessTokenFor(t, "r10.body")).headers;
});
afterAll(async () => {
  await t.stop();
});

const oversized = "x".repeat(UNAUTHENTICATED_AUTH_BODY_MAX + 1);

function post(path: string, body: BodyInit, ip = "198.51.100.20") {
  return t.app.request(
    path,
    { method: "POST", headers: { "content-type": "application/json" }, body },
    from(ip),
  );
}

describe("unauthenticated auth body limit", () => {
  it("rejects an oversized body on the auth routes that read it", async () => {
    const paths = [
      "/v1/auth/sign-in",
      "/v1/auth/sign-in/username",
      "/v1/auth/sign-in/email",
      "/v1/devices/00000000-0000-7000-8000-000000000001/unlock",
      "/v1/auth/passkey/verify-authentication",
    ];
    for (const path of paths) {
      const res = await post(path, oversized);
      expect(res.status, path).toBe(413);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      expect(await res.json()).toMatchObject({
        type: "https://olliefms.org/problems/payload-too-large",
        status: 413,
      });
    }
  });

  it("rejects a chunked body with no content-length once it passes the cap", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(oversized));
        controller.close();
      },
    });
    const res = await t.app.request(
      "/v1/auth/sign-in/username",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stream,
        duplex: "half",
      } as RequestInit,
      from("198.51.100.21"),
    );
    expect(res.status).toBe(413);
  });

  it("still accepts a normal sign-in body and caps authenticated routes at 1 MiB", async () => {
    const signIn = await post(
      "/v1/auth/sign-in",
      JSON.stringify({ username: "r10.body", password: "nope" }),
      "198.51.100.22",
    );
    expect(signIn.status).toBe(401);
    const under = await t.app.request(`/v1/principals/${userId}/disable`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: oversized,
    });
    expect(under.status).not.toBe(413);
    const over = await t.app.request(`/v1/principals/${userId}/disable`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "x".repeat(AUTHENTICATED_BODY_MAX + 1),
    });
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({
      type: "https://olliefms.org/problems/payload-too-large",
      status: 413,
      detail: "Request body exceeds 1 MiB",
    });
  });
});
