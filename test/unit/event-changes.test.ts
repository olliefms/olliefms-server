import { describe, expect, it } from "vitest";
import type { SignedIn } from "../../src/core/auth/principal.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { changePayload, presentEventPayload, registerChangeView } from "../../src/events/changes.js";
import "../../src/policy/drivers.js";
import "../../src/policy/facilities.js";

// Old and new values in update events (src/events/changes.ts): built from the
// policy's view, and cut down per reader by the record's own mask.

const caller = (scopes: readonly Scope[]): SignedIn => ({
  kind: "token",
  principalId: "p-caller",
  label: "user",
  issuer: "builtin",
  subject: "s",
  clientId: "c",
  displayName: "caller",
  scopes: [...scopes],
  expiresAt: new Date(Date.now() + 60_000),
});

type Widget = { id: string; label: string; secret: number; x: number; y: number };
registerChangeView<Widget>("test-widget", {
  view: (w) => ({ id: w.id, label: w.label, secret: w.secret * 100, x: w.x, y: w.y }),
  mask: (p) =>
    new Set(
      p.kind !== "anonymous" && p.scopes.includes(SCOPE.payRead)
        ? ["id", "label", "secret", "x", "y"]
        : ["id", "label", "x"],
    ),
  names: { position: ["x", "y"] },
});

const a: Widget = { id: "w1", label: "A", secret: 1, x: 1, y: 2 };
const b: Widget = { id: "w1", label: "B", secret: 2, x: 3, y: 4 };

describe("changePayload", () => {
  it("takes each named value from the view, before and after", () => {
    expect(changePayload("test-widget", a, b, ["label", "secret", "position"])).toEqual({
      changed: ["label", "secret", "position"],
      before: { label: "A", secret: 100, position: { x: 1, y: 2 } },
      after: { label: "B", secret: 200, position: { x: 3, y: 4 } },
    });
  });

  it("refuses a kind with no view registered", () => {
    expect(() => changePayload("test-unregistered", a, b, ["label"])).toThrow(/no change view/);
  });
});

describe("presentEventPayload", () => {
  const payload = changePayload("test-widget", a, b, ["label", "secret", "position"]);

  it("shows every value to a reader who sees every field", () => {
    expect(presentEventPayload(caller([SCOPE.payRead]), "test-widget", payload)).toEqual(payload);
  });

  it("drops values the reader's mask hides, and a name only partly shown, but keeps changed", () => {
    expect(presentEventPayload(caller([]), "test-widget", payload)).toEqual({
      changed: ["label", "secret", "position"],
      before: { label: "A" },
      after: { label: "B" },
    });
  });

  it("passes a payload without values unchanged", () => {
    expect(presentEventPayload(caller([]), "test-widget", { changed: ["label"] })).toEqual({
      changed: ["label"],
    });
    expect(presentEventPayload(caller([]), "test-widget", { name: "x" })).toEqual({ name: "x" });
  });

  it("shows no values for a kind with no view registered", () => {
    expect(
      presentEventPayload(caller([SCOPE.payRead]), "test-unregistered", {
        changed: ["a"],
        before: { a: 1 },
        after: { a: 2 },
      }),
    ).toEqual({ changed: ["a"], before: {}, after: {} });
  });

  it("masks driver pay rates like the driver record", () => {
    const masked = presentEventPayload(caller([SCOPE.driversRead, SCOPE.eventsRead]), "driver", {
      changed: ["name", "payRates"],
      before: { name: "A", payRates: { loadedRatePerMile: 0.5 } },
      after: { name: "B", payRates: { loadedRatePerMile: 0.6 } },
    });
    expect(masked).toEqual({ changed: ["name", "payRates"], before: { name: "A" }, after: { name: "B" } });
  });

  it("shows facility coordinates as one change of lat and lng", () => {
    const payload = {
      changed: ["coordinates"],
      before: { coordinates: { lat: null, lng: null } },
      after: { coordinates: { lat: 1, lng: 2 } },
    };
    expect(presentEventPayload(caller([SCOPE.facilitiesRead]), "facility", payload)).toEqual(payload);
  });
});
