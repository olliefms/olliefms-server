import { describe, expect, it } from "vitest";
import { gonePage, trackingPage } from "../../src/tracking/page.js";
import { type LinkRow, linkExpiresAt, linkState, newToken, TOKEN_PATTERN } from "../../src/tracking/store.js";
import type { TrackingView } from "../../src/tracking/view.js";

// A tracking link's state (decision B8) and the page's escaping (B10).

const DAY = 86_400_000;
const created = new Date("2026-12-01T00:00:00Z");
const link = (over: Partial<LinkRow> = {}) => ({ createdAt: created, revokedAt: null, ...over }) as LinkRow;
const life = { expireAfterDeliveryDays: 7, maxDays: 60 };
const facts = { cancelled: false, enabled: true, deliveredAt: null as Date | null };
const at = (days: number) => new Date(created.getTime() + days * DAY);

describe("tracking link state", () => {
  it("is active, paused, revoked or expired", () => {
    expect(linkState(link(), facts, life, at(1))).toBe("active");
    expect(linkState(link(), { ...facts, enabled: false }, life, at(1))).toBe("paused");
    expect(linkState(link({ revokedAt: at(1) }), facts, life, at(2))).toBe("revoked");
    expect(linkState(link(), { ...facts, cancelled: true }, life, at(1))).toBe("expired");
    // Paused does not outlive the cap.
    expect(linkState(link(), { ...facts, enabled: false }, life, at(60))).toBe("expired");
  });

  it("expires the given days after final delivery, or at the cap", () => {
    const delivered = { ...facts, deliveredAt: at(10) };
    expect(linkState(link(), delivered, life, at(16.9))).toBe("active");
    expect(linkState(link(), delivered, life, at(17))).toBe("expired");
    expect(linkExpiresAt(link(), delivered, life)).toEqual(at(17));
    expect(linkExpiresAt(link(), facts, life)).toEqual(at(60));
    expect(linkExpiresAt(link(), { ...facts, deliveredAt: at(58) }, life)).toEqual(at(60));
    expect(linkExpiresAt(link({ revokedAt: at(1) }), facts, life)).toBeNull();
  });

  it("makes 256-bit tokens in one spelling", () => {
    const a = newToken();
    expect(a).toMatch(TOKEN_PATTERN);
    expect(newToken()).not.toBe(a);
  });
});

describe("tracking page", () => {
  const view: TrackingView = {
    version: "tracking.v1",
    state: "active",
    carrier: { name: `<script>alert(1)</script>`, logoUrl: null },
    load: { number: `"><img src=x onerror=alert(1)>`, customerRef: null },
    status: "in_transit",
    stops: [
      {
        position: 1,
        type: "pickup",
        name: "A & B <Dock>",
        city: "Memphis",
        state: "TN",
        timezone: "America/Chicago",
        appointment: { kind: "appointment", start: "2026-12-01T08:00:00-06:00", end: null },
        eta: null,
        arrivedAt: "2026-12-01T08:05:00-06:00",
        departedAt: null,
      },
    ],
    position: {
      lat: 35.71,
      lng: -88.46,
      precise: false,
      near: null,
      recordedAt: "2026-12-01T15:00:00Z",
      timezone: "America/Chicago",
    },
    generatedAt: "2026-12-01T15:01:00Z",
  };

  it("escapes everything and carries no script", () => {
    const page = trackingPage(view);
    expect(page).not.toMatch(/<script/i);
    expect(page).not.toContain("<img src=x");
    expect(page).toContain("A &amp; B &lt;Dock&gt;");
    expect(page).toContain("Near 35.71, -88.46");
    expect(page).toContain('http-equiv="refresh"');
    expect(page).toContain("Dec 1, 8:05 AM CST");
    // The position's time, and the page's, in the position's zone.
    expect(page).toContain("As of Dec 1, 9:00 AM CST");
    expect(page).toContain("Updated Dec 1, 9:01 AM CST");
  });

  it("names the town, with the coordinates below it", () => {
    const at = (over: object) =>
      trackingPage({
        ...view,
        position: { ...(view.position as NonNullable<TrackingView["position"]>), ...over },
      });
    const coarse = at({ near: "Coeur d'Alene & <b>, ID" });
    expect(coarse).toContain("Near Coeur d&#39;Alene &amp; &lt;b&gt;, ID");
    expect(coarse).toContain("About 35.71, -88.46");
    const precise = at({ near: "Jackson, TN", precise: true, lat: 35.71234, lng: -88.45678 });
    expect(precise).toContain("Near Jackson, TN");
    expect(precise).toContain(">35.71234, -88.45678<");
  });

  it("does not refresh a page for a gone link", () => {
    expect(gonePage(null, "gone")).not.toContain('http-equiv="refresh"');
  });
});
