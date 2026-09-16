import { describe, expect, it } from "vitest";
import { conflict, notFound, Problem } from "../../src/http/problems.js";

describe("Problem", () => {
  it("builds a typed problem", () => {
    const p = notFound("trip 123");
    expect(p).toBeInstanceOf(Problem);
    expect(p.status).toBe(404);
    expect(p.type).toBe("https://olliefms.org/problems/not-found");
    expect(p.toBody()).toEqual({ type: p.type, title: "Not Found", status: 404, detail: "trip 123" });
  });
  it("carries extra members", () => {
    const p = conflict("trip is dispatched", { allowed: ["undispatch"] });
    expect(p.toBody()).toMatchObject({ status: 409, allowed: ["undispatch"] });
  });
});
