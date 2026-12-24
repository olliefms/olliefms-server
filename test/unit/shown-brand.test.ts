import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../../src/db/client.js";
import { lastShownBrand, shownBrand } from "../../src/email/brand.js";
import { SHOWN_FRESH_MS, SHOWN_WAIT_MS } from "../../src/shownCache.js";
import { runInTenant } from "../../src/tenancy/context.js";

// A database that answers each brand read (two selects) as told.
function database(answer: () => Promise<{ color: string }>) {
  let reads = 0;
  const select = (fields: object) => ({
    from: () => {
      if ("name" in fields) return { where: async () => [{ name: "Acme" }] };
      reads++;
      return answer().then(({ color }) => [{ displayName: null, mainColor: color }]);
    },
  });
  return { db: { select } as unknown as Pick<Db, "select">, reads: () => reads };
}

describe("the brand on public pages", () => {
  let n = 0;
  let tenant = "";
  beforeEach(() => {
    vi.useFakeTimers();
    tenant = `00000000-0000-0000-0000-0000000001${String(n++).padStart(2, "0")}`;
  });
  afterEach(() => vi.useRealTimers());

  it("is read once however many ask, and again after a few seconds", async () => {
    let color = "#111111";
    const { db, reads } = database(async () => ({ color }));
    await runInTenant(tenant, async () => {
      expect(lastShownBrand()).toBeNull();
      await Promise.all([shownBrand(db), shownBrand(db), shownBrand(db)]);
      color = "#222222";
      expect((await shownBrand(db))?.mainColor).toBe("#111111");
      expect(reads()).toBe(1);
      vi.advanceTimersByTime(SHOWN_FRESH_MS);
      expect((await shownBrand(db))?.mainColor).toBe("#222222");
      expect(lastShownBrand()?.mainColor).toBe("#222222");
    });
    await runInTenant("00000000-0000-0000-0000-0000000002ff", async () =>
      expect(lastShownBrand()).toBeNull(),
    );
  });

  it("isn't waited on when the database says nothing, and the last one is shown", async () => {
    let stuck = false;
    const { db } = database(() => (stuck ? new Promise(() => {}) : Promise.resolve({ color: "#111111" })));
    await runInTenant(tenant, async () => {
      await shownBrand(db);
      stuck = true;
      vi.advanceTimersByTime(SHOWN_FRESH_MS);
      const late = shownBrand(db);
      await vi.advanceTimersByTimeAsync(SHOWN_WAIT_MS);
      expect((await late)?.mainColor).toBe("#111111");
      // Nor by the next one.
      expect((await shownBrand(db))?.mainColor).toBe("#111111");
    });
  });

  it("fails in time when it was never read", async () => {
    const { db } = database(() => new Promise(() => {}));
    await runInTenant(tenant, async () => {
      const failed = expect(shownBrand(db)).rejects.toThrow("no answer in time");
      await vi.advanceTimersByTimeAsync(SHOWN_WAIT_MS);
      await failed;
    });
  });
});
