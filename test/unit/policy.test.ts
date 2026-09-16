import { describe, expect, it } from "vitest";
import { fields, internal, present } from "../../src/policy/present.js";
import { unionMask } from "../../src/policy/roleMask.js";
import { assertMaskExcludesSensitive, SENSITIVE_FIELDS } from "../../src/policy/sensitive.js";

type Trip = { id: string; status: string; notes: string; internal_notes: string };

describe("presenter", () => {
  it("drops fields outside the mask", () => {
    const row = internal<Trip>({ id: "t1", status: "planned", notes: "n", internal_notes: "secret" });
    const out = present(row, fields<Trip>()("id", "status", "notes"));
    expect(out).toEqual({ id: "t1", status: "planned", notes: "n" });
    expect("internal_notes" in out).toBe(false);
  });
  it("unions role masks", () => {
    const m = unionMask(["driver", "owner"], {
      driver: fields<Trip>()("id"),
      dispatcher: fields<Trip>()("id", "notes"),
      fleet_manager: fields<Trip>()("id", "notes", "internal_notes"),
      owner: fields<Trip>()("id", "notes", "internal_notes"),
    });
    expect([...m].sort()).toEqual(["id", "internal_notes", "notes"]);
  });
  it("catches a mask that leaks a sensitive field", () => {
    expect(SENSITIVE_FIELDS.trips).toContain("internal_notes");
    expect(() => assertMaskExcludesSensitive("trips", new Set(["id", "internal_notes"]))).toThrow(
      /internal_notes/,
    );
    expect(() => assertMaskExcludesSensitive("trips", new Set(["id"]))).not.toThrow();
  });
});
