import { describe, expect, it } from "vitest";
import { UUID_RE, uuidv7 } from "../../src/ids.js";

describe("uuidv7", () => {
  it("sorts in the order made, within one millisecond too", () => {
    const now = Date.now() + 10_000;
    const ids = Array.from({ length: 5000 }, () => uuidv7(now));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids.slice(0, 50)) {
      expect(id).toMatch(UUID_RE);
      expect(id[14]).toBe("7");
      expect("89ab").toContain(id[19]);
    }
  });

  it("keeps a time given from the past", () => {
    const id = uuidv7(Date.UTC(2020, 0, 1));
    expect(Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16)).toBe(Date.UTC(2020, 0, 1));
  });
});
