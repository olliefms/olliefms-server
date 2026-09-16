import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";

describe("GET /v1/system/health", () => {
  it("returns ok", async () => {
    const app = buildApp({});
    const res = await app.request("/v1/system/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });
});
