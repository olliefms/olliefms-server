import { describe, expect, it } from "vitest";
import { FIX_FEATURES, FIXES, sectionOn } from "../../src/attention/kinds.js";
import {
  FEATURE_NAMES,
  type Feature,
  featureAsked,
  featureOfPath,
  featuresOffFrom,
  neededBy,
  needsOf,
  TAKEN_WHILE_OFF,
} from "../../src/features/catalog.js";
import { stubApp } from "../helpers/stubApp.js";

// Which routes belong to which feature a company can switch off
// (docs/design/feature-switches.md).

type Op = { method: string; path: string; id: string; tag: string; feature?: string };

async function operations(): Promise<Op[]> {
  const doc = (await (await stubApp().request("/openapi.json")).json()) as {
    paths: Record<string, Record<string, { operationId: string; tags?: string[]; "x-feature"?: string }>>;
  };
  return Object.entries(doc.paths).flatMap(([path, item]) =>
    Object.entries(item).map(([method, o]) => ({
      method: method.toUpperCase(),
      path,
      id: o.operationId,
      tag: o.tags?.[0] ?? "",
      ...(o["x-feature"] ? { feature: o["x-feature"] } : {}),
    })),
  );
}
const ops = await operations();

// The groups of operations that are never switched off. A new group is put
// here or in the catalog: this test fails until someone decides.
const CORE = new Set([
  "agentLinks",
  "accounts",
  "attention",
  "brand",
  "checkCalls",
  "customers",
  "devices",
  "documents",
  "driverMeasures",
  "drivers",
  "email",
  "events",
  "export",
  "facilities",
  "fleets",
  "idp",
  "instance",
  "loads",
  "me",
  "modules",
  "notifications",
  "payPlans",
  "performance",
  "positions",
  "principals",
  "push",
  "safetyRecords",
  "settings",
  "system",
  "terminals",
  "trailers",
  "trips",
  "trucks",
  "users",
  "v2Import",
  "webhooks",
]);
// Operations of a core group that belong to a feature by their path.
const BY_PATH: Record<string, Feature> = {
  "customers.account": "receivables",
  "customers.createStatement": "receivables",
  "customers.factoring": "factoring",
  "customers.insuranceCheck": "compliance",
  "customers.insuranceRequirements.get": "compliance",
  "customers.insuranceRequirements.put": "compliance",
  "customers.setFactorNotice": "factoring",
  "customers.setFactoring": "factoring",
  "customers.statementPdf": "receivables",
  "customers.statements": "receivables",
  "me.acknowledgeDefect": "maintenance",
  "me.getDefect": "maintenance",
  "me.getInspection": "inspections",
  "me.inspectionForm": "inspections",
  "me.inspectionPdf": "inspections",
  "me.inspections": "inspections",
  "me.reportDefect": "maintenance",
  "me.reviewInspection": "inspections",
  "me.submitInspection": "inspections",
  "settings.paySchedule.get": "driver_pay",
  "settings.paySchedule.put": "driver_pay",
  "settings.minimumPay.get": "driver_pay",
  "settings.minimumPay.put": "driver_pay",
  "settings.minimumPay.delete": "driver_pay",
  "drivers.minimumPay.get": "driver_pay",
  "drivers.minimumPay.put": "driver_pay",
  "drivers.minimumPay.delete": "driver_pay",
  "settings.perDiem.get": "driver_pay",
  "settings.perDiem.put": "driver_pay",
  "payPlans.perDiem.get": "driver_pay",
  "payPlans.perDiem.put": "driver_pay",
  "payPlans.minimumPay.get": "driver_pay",
  "payPlans.minimumPay.put": "driver_pay",
  "payPlans.minimumPay.delete": "driver_pay",
  "terminals.perDiem.get": "driver_pay",
  "terminals.perDiem.put": "driver_pay",
  "drivers.daysAway.correct": "driver_pay",
  "drivers.daysAway.list": "driver_pay",
  "drivers.daysAway.pdf": "driver_pay",
  "drivers.bonuses": "driver_pay",
  "drivers.referral.get": "driver_pay",
  "drivers.referral.put": "driver_pay",
  "trips.countForBonus": "driver_pay",
  "trips.excuseForBonus": "driver_pay",
  "drivers.perDiem.get": "driver_pay",
  "drivers.perDiem.put": "driver_pay",
  "trips.hoursPlan": "hours_of_service",
  "trips.leaveTip": "driver_tips",
  "trips.tips": "driver_tips",
  "trips.voteOnTip": "driver_tips",
};

describe("the feature catalog", () => {
  it("says of every operation whose it is", () => {
    const byPath: Record<string, string> = {};
    const undecided: string[] = [];
    for (const op of ops) {
      const group = op.id.split(".")[0] as string;
      expect(op.feature, op.id).toBe(featureOfPath(op.path));
      if (CORE.has(group)) {
        if (op.feature) byPath[op.id] = op.feature;
      } else if (!op.feature) undecided.push(op.id);
    }
    expect(undecided).toEqual([]);
    expect(byPath).toEqual(BY_PATH);
    expect([...new Set(ops.flatMap((o) => o.feature ?? []))].sort()).toEqual([...FEATURE_NAMES].sort());
  });

  it("asks for a feature on its writes only, however the path is written", () => {
    expect(featureAsked("GET", "/v1/ifta/profile")).toBeUndefined();
    expect(featureAsked("HEAD", "/v1/ifta/profile")).toBeUndefined();
    expect(featureAsked("PUT", "/v1/ifta/profile")).toBe("ifta");
    expect(featureAsked("PUT", "/v1/ifta/profile/")).toBe("ifta");
    expect(featureAsked("PUT", "/v1/invoices/abc/payment")).toBe("invoicing");
    expect(featureAsked("POST", "/v1/invoices/abc/adjustments")).toBe("receivables");
    expect(featureAsked("POST", "/v1/factors")).toBe("factoring");
    expect(featureAsked("PATCH", "/v1/customers/abc")).toBeUndefined();
    expect(featureAsked("PATCH", "/v1/trips/abc/pay")).toBeUndefined();
    expect(featureAsked("POST", "/v1/me/inspections")).toBeUndefined();
    expect(featureAsked("PATCH", "/v1/maintenance/inspections/checklist")).toBe("inspections");
    expect(featureAsked("POST", "/v1/iftamore")).toBeUndefined();
  });

  it("takes back while off only by routes there are, each a feature's", () => {
    const routes = new Map(ops.map((o) => [`${o.method} ${o.path.replace(/\{[^}]+\}/g, "*")}`, o.feature]));
    for (const rule of TAKEN_WHILE_OFF) expect(routes.get(rule), rule).toBeDefined();
    expect(featureAsked("POST", "/v1/invoices/abc/void")).toBeUndefined();
    expect(featureAsked("POST", "/v1/invoices/abc/void/")).toBeUndefined();
    expect(featureAsked("POST", "/v1/invoices/abc/send")).toBe("invoicing");
  });

  it("knows what each way of putting something right is part of", () => {
    for (const fix of FIXES) {
      const op = ops.find((o) => o.id === fix);
      expect(op, fix).toBeDefined();
      expect(FIX_FEATURES[fix], fix).toBe(op && featureAsked(op.method, op.path));
    }
  });

  it("needs only features there are, and never in a circle", () => {
    const reach = (f: Feature, seen: Feature[] = []): Feature[] => {
      expect(seen, `${f} needs itself`).not.toContain(f);
      return needsOf(f).flatMap((n) => [n, ...reach(n, [...seen, f])]);
    };
    for (const f of FEATURE_NAMES) for (const n of reach(f)) expect(FEATURE_NAMES).toContain(n);
    expect(neededBy("invoicing")).toEqual(["receivables", "accounting"]);
  });
});

describe("what is stored", () => {
  const since = "2026-12-24T10:00:00.000Z";
  it("is what is off, and nothing else", () => {
    expect(featuresOffFrom(null).size).toBe(0);
    expect(featuresOffFrom({ ifta: "not a time", unknown: since }).size).toBe(0);
    expect([...featuresOffFrom({ ifta: since })]).toEqual([["ifta", new Date(since)]]);
  });
  it("takes with it whatever needs it, all the way", () => {
    expect([...featuresOffFrom({ invoicing: since }).keys()].sort()).toEqual([
      "accounting",
      "carrier_statements",
      "factoring",
      "invoicing",
      "receivables",
    ]);
  });
});

describe("needs-attention sections", () => {
  it("go when all of their kinds are off", () => {
    const off = (...names: Feature[]) => new Map(names.map((f) => [f, new Date()]));
    expect(sectionOn("maintenance", off("maintenance"))).toBe(false);
    expect(sectionOn("billing", off("receivables"))).toBe(true);
    expect(sectionOn("billing", off("invoicing", "receivables", "carrier_statements"))).toBe(false);
    expect(sectionOn("expenses", off("expenses"))).toBe(false);
    expect(sectionOn("trips", off(...FEATURE_NAMES))).toBe(true);
    for (const section of ["compliance", "equipment"] as const)
      expect(sectionOn(section, off(...FEATURE_NAMES)), section).toBe(true);
    for (const section of ["driver_pay", "fuel_tax", "accounting", "facilities"] as const)
      expect(sectionOn(section, off(...FEATURE_NAMES)), section).toBe(false);
  });
});
