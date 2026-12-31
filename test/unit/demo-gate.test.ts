import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { blockedInDemo } from "../../src/demo/gate.js";

// What strangers may write in a demo (src/demo/gate.ts), against every write the
// API has. A route in a new area fails here until somebody has decided on it.

const { paths } = JSON.parse(readFileSync(new URL("../../openapi.json", import.meta.url), "utf8")) as {
  paths: Record<string, Record<string, unknown>>;
};
const writes = Object.entries(paths).flatMap(([path, ops]) =>
  Object.keys(ops)
    .filter((m) => ["post", "put", "patch", "delete"].includes(m))
    .map((m) => ({ method: m.toUpperCase(), path, sent: path.replaceAll(/\{\w+\}/g, "x1") })),
);

// Ordinary work: records of the demo's own, deleted with it.
const OPEN_AREAS = new Set([
  "accounting",
  "agent-links",
  "bonus-awards",
  "bonus-programs",
  "carrier-statements",
  "compliance",
  "customers",
  "devices",
  "documents",
  "driver-measures",
  "driver-reimbursements",
  "drivers",
  "escrow-accounts",
  "expenses",
  "facilities",
  "facility-tips",
  "fleets",
  "factoring",
  "factors",
  "hos",
  "ifta",
  "invoices",
  "leases",
  "loads",
  "maintenance",
  "me",
  "notifications",
  "pay-adjustments",
  "pay-deductions",
  "pay-plans",
  "payments",
  "positions",
  "safety-records",
  "scale-tickets",
  "settings",
  "settlements",
  "terminals",
  "tolls",
  "tracking",
  "trailers",
  "trips",
  "trucks",
]);

describe("a demo company's gate", () => {
  it("lets through writes in reviewed areas only", () => {
    const open = writes.filter((w) => !blockedInDemo(w.method, w.sent, true));
    expect(new Set(open.map((w) => w.path.split("/")[2]))).toEqual(OPEN_AREAS);
  });

  it("refuses a visitor's demo its accounts, programs, secrets and name", () => {
    for (const area of [
      "imports",
      "idp",
      "users",
      "principals",
      "modules",
      "webhooks",
      "push",
      "system",
      "instance",
      "admin",
    ]) {
      const there = writes.filter((w) => w.path.startsWith(`/v1/${area}/`) || w.path === `/v1/${area}`);
      expect(there.length, area).toBeGreaterThan(0);
      for (const w of there)
        expect(blockedInDemo(w.method, w.sent, true), `${w.method} ${w.path}`).toBe(true);
    }
    expect(blockedInDemo("POST", "/v1/devices", true)).toBe(true);
    expect(blockedInDemo("POST", "/v1/devices/", true)).toBe(true);
    expect(blockedInDemo("POST", "/v1/devices/x1/rotate-secret", true)).toBe(true);
    expect(blockedInDemo("GET", "/v1/export/files", true)).toBe(true);
  });

  it("refuses webhooks wherever they are asked for, in every demo", () => {
    // The tracking page's own form, which the API's document doesn't list.
    expect(blockedInDemo("POST", "/track/x1/updates/webhook", false)).toBe(true);
    for (const w of writes.filter((w) => w.path.includes("webhooks")))
      expect(blockedInDemo(w.method, w.sent, false), `${w.method} ${w.path}`).toBe(true);
  });

  it("leaves tablets, trucks and reading alone", () => {
    for (const path of [
      "/v1/devices/pairing-codes",
      "/v1/devices/pair",
      "/v1/devices/x1/unlock",
      "/v1/devices/x1/revoke",
      "/v1/trucks",
    ])
      expect(blockedInDemo("POST", path, true), path).toBe(false);
    expect(blockedInDemo("GET", "/v1/idp/users", true)).toBe(false);
    expect(blockedInDemo("GET", "/v1/system/version", true)).toBe(false);
    // The one made on the host is its owner's to run.
    expect(blockedInDemo("POST", "/v1/idp/users", false)).toBe(false);
    expect(blockedInDemo("PATCH", "/v1/system/brand", false)).toBe(false);
  });
});
