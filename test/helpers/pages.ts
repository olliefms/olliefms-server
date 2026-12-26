import { expect } from "vitest";
import type { TestApp } from "./app.js";

type Page = { items: unknown[]; nextCursor: string | null; total?: number };

// Checks that a list opens at any place: read page after page, and by offset,
// it holds the same records in the same order, and total counts them. Give it
// a list with at least two records, or how many there are to be.
export async function expectPages(
  app: TestApp["app"],
  headers: Record<string, string>,
  path: string,
  least = 2,
): Promise<void> {
  const read = async (params: Record<string, string>): Promise<Page> => {
    const query = new URLSearchParams(params);
    const url = `${path}${path.includes("?") ? "&" : "?"}${query}`;
    const res = await app.request(url, { headers });
    expect(res.status, `${url}: ${await res.clone().text()}`).toBe(200);
    return (await res.json()) as Page;
  };
  const all: unknown[] = [];
  let cursor: string | null = null;

  do {
    const page: Page = await read({ limit: "200", ...(cursor ? { cursor } : {}) });
    expect(page).not.toHaveProperty("total");
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  expect(all.length, path).toBeGreaterThanOrEqual(least);
  const n = all.length;
  const skip = Math.max(0, n - 2);
  const late = await read({ limit: "1", offset: String(skip), total: "true" });
  expect(late.total, path).toBe(n);
  expect(late.items, path).toEqual(all.slice(skip, skip + 1));
  expect(late.nextCursor === null, path).toBe(skip + 1 >= n);
  // A page opened by its number goes on by cursor, and still counts everything.
  if (late.nextCursor) {
    const last = await read({ limit: "1", cursor: late.nextCursor, total: "true" });
    expect(last, path).toEqual({ ...last, items: all.slice(n - 1), nextCursor: null, total: n });
  }
  const past = await read({ offset: String(n), total: "true" });
  expect(past, path).toEqual({ ...past, items: [], nextCursor: null, total: n });
  const both = await app.request(`${path}${path.includes("?") ? "&" : "?"}cursor=x&offset=0`, { headers });
  expect(both.status, path).toBe(400);
}
