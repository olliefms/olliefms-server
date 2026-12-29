import { describe, expect, it } from "vitest";
import { turns } from "../../src/http/listLimits.js";

const soon = () => new Promise((r) => setTimeout(r, 5));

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
