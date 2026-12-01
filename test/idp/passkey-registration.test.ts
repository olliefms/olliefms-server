import { describe, expect, it } from "vitest";
import { stripCreateSession } from "../../src/idp/routes.js";

describe("stripCreateSession", () => {
  it("removes createSession so verify-registration cannot mint a session", async () => {
    const payload = JSON.stringify({ name: "phone", createSession: true, response: { id: "abc" } });
    const req = new Request("http://localhost/v1/auth/passkey/verify-registration", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(payload.length) },
      body: payload,
    });
    const stripped = await stripCreateSession(req);
    expect(await stripped.json()).toEqual({ name: "phone", response: { id: "abc" } });
    expect(stripped.headers.get("content-length")).not.toBe(req.headers.get("content-length"));
  });

  it("leaves a body without createSession untouched", async () => {
    const req = new Request("http://localhost/v1/auth/passkey/verify-registration", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "phone", response: { id: "abc" } }),
    });
    expect(await stripCreateSession(req)).toBe(req);
  });
});
