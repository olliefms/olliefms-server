import { describe, expect, it } from "vitest";
import { queryTimeLimit, withoutQueryTimeLimit, withQueryTimeLimit } from "../../src/db/timeLimit.js";
import { turns } from "../../src/http/listLimits.js";

const soon = () => new Promise((r) => setTimeout(r, 5));

describe("the time limit", () => {
  it("is not carried into work begun without it", async () => {
    await withQueryTimeLimit(5, async () => {
      expect(queryTimeLimit()).toBe(5);
      const shared = await withoutQueryTimeLimit(async () => {
        await soon();
        return queryTimeLimit();
      });
      expect(shared).toBeUndefined();
      expect(queryTimeLimit()).toBe(5);
    });
  });
});

describe("turns", () => {
  it("lets a few in at once and the others in order", async () => {
    const take = turns(2, 1000);
    const order: string[] = [];
    const enter = async (name: string) => {
      const leave = await take("a");
      order.push(name);
      return leave;
    };
    const first = await enter("1");
    const second = await enter("2");
    const third = enter("3");
    const fourth = enter("4");
    await soon();
    expect(order).toEqual(["1", "2"]);
    first?.();
    await soon();
    expect(order).toEqual(["1", "2", "3"]);
    // Another company has turns of its own.
    expect(await take("b")).toBeTypeOf("function");
    second?.();
    expect(await fourth).toBeTypeOf("function");
    (await third)?.();
  });

  it("gives up the place of a caller who left", async () => {
    const take = turns(1, 1000);
    const first = await take("a");
    const caller = new AbortController();
    const second = take("a", caller.signal);
    const third = take("a");
    caller.abort();
    expect(await second).toBeUndefined();
    expect(await take("a", AbortSignal.abort())).toBeUndefined();
    first?.();
    (await third)?.();
    expect(await take("a")).toBeTypeOf("function");
  });

  it("gives up after the wait and keeps the count right", async () => {
    const take = turns(1, 20);
    const leave = await take("a");
    expect(await take("a")).toBeUndefined();
    leave?.();
    const again = await take("a");
    expect(again).toBeTypeOf("function");
    // Still one at a time.
    expect(await take("a")).toBeUndefined();
    again?.();
    expect(await take("a")).toBeTypeOf("function");
  });
});
