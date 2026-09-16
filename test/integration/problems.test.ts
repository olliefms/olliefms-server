import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";

describe("error handling", () => {
  it("renders unknown routes as problem+json", async () => {
    const res = await buildApp({}).request("/v1/nope");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/not-found", status: 404 });
  });
});
