import { describe, expect, it } from "vitest";
import { decodeOrderedNumberCursor } from "../../src/http/listFilters.js";
import { decodeCursor, encodeCursor, page } from "../../src/http/pagination.js";

describe("pagination", () => {
  it("round-trips a cursor", () => {
    const c = encodeCursor({ id: "abc", at: "2026-01-01T00:00:00Z" });
    expect(decodeCursor(c)).toEqual({ id: "abc", at: "2026-01-01T00:00:00Z" });
  });
  it("rejects garbage", () => {
    expect(() => decodeCursor("not-base64!!")).toThrow(/cursor/);
  });
  it("rejects an events cursor whose id is not a safe integer", () => {
    const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    expect(decodeOrderedNumberCursor(cursor({ id: 0 }), "oldest")).toBe(0);
    expect(decodeOrderedNumberCursor(cursor({ id: 12 }), "oldest")).toBe(12);
    for (const value of [null, { id: "no" }, { id: "x" }, { id: -1 }, { id: 1.5 }, {}, { id: 1e20 }]) {
      expect(() => decodeOrderedNumberCursor(cursor(value), "oldest")).toThrow(/cursor/);
    }
  });
  it("pages by limit+1 convention", () => {
    const rows = [{ id: "1" }, { id: "2" }, { id: "3" }];
    const r = page({ rows }, 2, (row) => ({ id: row.id }));
    expect(r.items).toEqual([{ id: "1" }, { id: "2" }]);
    expect(r.nextCursor).not.toBeNull();
    expect(decodeCursor(r.nextCursor as string)).toEqual({ id: "2" });
    expect(page({ rows: rows.slice(0, 2) }, 2, (row) => ({ id: row.id })).nextCursor).toBeNull();
  });
});
