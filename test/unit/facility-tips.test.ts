import { describe, expect, it } from "vitest";
import { type Judged, type Opinion, standingsOf } from "../../src/facilityTips/standing.js";

// How far a tip is trusted, from what people said of it.

const day = (n: number) => new Date(Date.UTC(2027, 0, n));
const said = (person: string, verdict: Opinion["verdict"], n: number): Opinion => ({
  person,
  verdict,
  at: day(n),
});
const tip = (over: Partial<Judged> = {}): Judged => ({
  id: "a",
  topic: "overnight_parking",
  answer: "yes",
  author: "ann",
  basisAt: day(1),
  checkedAt: null,
  hiddenAt: null,
  opinions: [],
  ...over,
});
const one = (over: Partial<Judged>, movedAt: Date | null = null) =>
  standingsOf([tip(over)], movedAt).get("a");

describe("one tip", () => {
  it("is current until someone doubts it, and its age is when it was last confirmed", () => {
    expect(one({})).toEqual({
      status: "current",
      doubts: [],
      confirmations: 0,
      reports: 0,
      lastConfirmedAt: day(1),
    });
    expect(one({ opinions: [said("bob", "confirm", 4), said("ann", "confirm", 9)] })).toMatchObject({
      status: "current",
      confirmations: 1,
      lastConfirmedAt: day(9),
    });
  });

  it("is disputed by one report and outdated by two, or by its author's own", () => {
    expect(one({ opinions: [said("bob", "outdated", 2)] })).toMatchObject({
      status: "disputed",
      doubts: ["reported"],
    });
    expect(one({ opinions: [said("bob", "outdated", 2), said("bob", "outdated", 3)] })).toMatchObject({
      status: "disputed",
      reports: 1,
    });
    const two = [said("bob", "outdated", 2), said("cy", "outdated", 3)];
    expect(one({ opinions: two })).toMatchObject({ status: "outdated", reports: 2 });
    expect(one({ opinions: [said("ann", "outdated", 2)] })).toMatchObject({ status: "outdated", reports: 1 });
  });

  it("is not its author's alone to take back once others vouch for it, nor to settle", () => {
    const back = said("ann", "outdated", 5);
    expect(one({ opinions: [said("bob", "confirm", 3), back] })).toMatchObject({
      status: "disputed",
      confirmations: 1,
    });
    expect(one({ basisAt: day(3), checkedAt: day(3), opinions: [back] })?.status).toBe("disputed");
    expect(one({ opinions: [said("bob", "outdated", 3), said("ann", "confirm", 4)] })?.status).toBe(
      "disputed",
    );
  });

  it("is settled by as many confirmations after the reports, two at most", () => {
    const two = [said("bob", "outdated", 2), said("cy", "outdated", 3)];
    expect(one({ opinions: [said("bob", "outdated", 2), said("cy", "confirm", 3)] })?.status).toBe("current");
    expect(one({ opinions: [...two, said("di", "confirm", 4)] })?.status).toBe("disputed");
    expect(one({ opinions: [...two, said("di", "confirm", 4), said("ed", "confirm", 5)] })?.status).toBe(
      "current",
    );
    // Confirmed before the report: says nothing of it.
    expect(one({ opinions: [said("cy", "confirm", 2), said("bob", "outdated", 3)] })?.status).toBe(
      "disputed",
    );
  });

  it("keeps a hazard up however many drivers call it over", () => {
    const opinions = ["ann", "bob", "cy"].map((p) => said(p, "outdated", 2));
    expect(one({ topic: "hazard", answer: null, opinions })?.status).toBe("disputed");
  });

  it("forgets what was said before its words were written or checked", () => {
    const opinions = [said("bob", "outdated", 2), said("cy", "outdated", 3)];
    expect(one({ basisAt: day(4), opinions })).toMatchObject({ status: "current", reports: 0 });
  });

  it("is in doubt once the facility has moved, until someone confirms it there", () => {
    expect(one({}, day(5))).toMatchObject({ status: "disputed", doubts: ["moved"] });
    expect(one({ opinions: [said("bob", "confirm", 6)] }, day(5))?.status).toBe("current");
  });
});

describe("tips that disagree", () => {
  const no = (over: Partial<Judged> = {}) =>
    tip({ id: "b", author: "bob", answer: "no", basisAt: day(2), ...over });
  const both = (a: Judged, b: Judged) => {
    const s = standingsOf([a, b], null);
    return [s.get("a")?.status, s.get("b")?.status];
  };

  it("are both disputed", () => {
    expect(both(tip(), no())).toEqual(["disputed", "disputed"]);
    expect(standingsOf([tip(), no()], null).get("a")?.doubts).toEqual(["conflicting"]);
  });

  it("are not once one is outdated or hidden, or on a topic with room for both", () => {
    const outdated = tip({ opinions: [said("cy", "outdated", 3), said("di", "outdated", 3)] });
    expect(both(outdated, no())).toEqual(["outdated", "current"]);
    expect(both(tip({ hiddenAt: day(3) }), no())[1]).toBe("current");
    expect(
      both(tip({ topic: "backing", answer: "easy" }), no({ topic: "backing", answer: "tight" })),
    ).toEqual(["current", "current"]);
    expect(both(tip(), no({ answer: "yes" }))).toEqual(["current", "current"]);
  });

  it("are settled for the one the office checks", () => {
    expect(both(tip(), no({ basisAt: day(5), checkedAt: day(5) }))).toEqual(["disputed", "current"]);
    // Until someone vouches for the other again.
    const again = tip({ opinions: [said("cy", "confirm", 6)] });
    expect(both(again, no({ basisAt: day(5), checkedAt: day(5) }))).toEqual(["disputed", "disputed"]);
  });
});
