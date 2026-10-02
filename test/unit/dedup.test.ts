import { describe, expect, it } from "vitest";
import { DeliveredSet } from "../../src/events/dedup.js";

describe("DeliveredSet", () => {
  it("delivers events exactly once even out of id order", () => {
    const delivered = new DeliveredSet();
    expect(delivered.add(3)).toBe(true);
    expect(delivered.add(1)).toBe(true);
    expect(delivered.add(2)).toBe(true);
    expect(delivered.add(1)).toBe(false);
    expect(delivered.add(3)).toBe(false);
    expect(delivered.add(2)).toBe(false);
  });

  it("evicts the oldest id once the cap is reached", () => {
    const delivered = new DeliveredSet(3);
    expect(delivered.add(1)).toBe(true);
    expect(delivered.add(2)).toBe(true);
    expect(delivered.add(3)).toBe(true);
    // Adding a 4th entry evicts id 1 once the cap is reached, so it can be re-added.
    expect(delivered.add(4)).toBe(true);
    expect(delivered.add(1)).toBe(true);
    // Re-adding 1 evicts 2. The set is 3, 4, and 1. Check 2 last, because adding it evicts 3.
    expect(delivered.add(3)).toBe(false);
    expect(delivered.add(4)).toBe(false);
    expect(delivered.add(2)).toBe(true);
  });
});
