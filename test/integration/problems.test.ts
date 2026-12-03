import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

describe("error handling", () => {
  it("renders unknown routes as problem+json", async () => {
    // Outside /v1. An unknown path under /v1 is covered by test/unit/credentials.test.ts
    // and the error contract in discovery.builtin.test.ts.
    const res = await t.app.request("/nope");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/not-found", status: 404 });
  });
});
