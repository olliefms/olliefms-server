import { describe, expect, it } from "vitest";
import { jobHandlers } from "../../src/boot.js";
import { loadConfig } from "../../src/config.js";

// Nothing leaves a demo company (docs/design/demo-company.md, DM14). Any job
// that sends to somebody or asks another service says what it does in a demo
// instead; the ones listed here have been checked to do neither. A new kind
// fails until it is one or the other.
const INSIDE = [
  "accounting.tick",
  "auth.company-apps-prune",
  "compliance.scan",
  "demo.refresh",
  "documents.access-prune",
  "email.prune",
  "ifta.distance",
  "miles.tick",
  "notifications.fanout",
  "notifications.prune",
  "per_diem.count",
  "positions.prune",
  "tenancy.deletion-notices",
  "tracking.tick",
  "trip.geofence",
  "trip.plan",
  "v2.prune",
];

describe("background jobs in a demo company", () => {
  it("say what they do instead of reaching outside", () => {
    const config = loadConfig({
      DATABASE_URL: "postgres://unused",
      AUTH_SECRET: "x".repeat(40),
      PUBLIC_BASE_URL: "http://localhost:3000",
      RP_ID: "localhost",
      GEOCODING: "on",
      GEOCODING_CONTACT: "ops@example.com",
      VALHALLA_URL: "http://localhost:8002",
    });
    const handlers = jobHandlers(null as never, config, "test");
    expect(
      handlers
        .filter((h) => h.outside === undefined)
        .map((h) => h.kind)
        .sort(),
    ).toEqual(INSIDE);
    const instead = handlers.flatMap((h) => (typeof h.outside === "object" ? [h.kind] : []));
    expect(instead.sort()).toMatchInlineSnapshot(`
      [
        "email.send",
        "facility.geocode",
        "factoring.report",
        "factoring.submit",
        "miles.fill",
        "miles.route",
        "push.deliver",
        "tracking.verify",
        "tracking.webhook",
        "webhook.deliver",
      ]
    `);
  });
});
