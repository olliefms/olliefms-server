import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { listParamsSchema, page } from "../../src/http/pagination.js";

type Schema = { $ref?: string; properties?: Record<string, unknown> };
type Operation = {
  operationId: string;
  parameters?: Array<{ name: string }>;
  responses: Record<string, { content?: Record<string, { schema?: Schema }> }>;
};
const spec = JSON.parse(readFileSync(new URL("../../openapi.json", import.meta.url), "utf8")) as {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema> };
};

// Lists read only page after page, and why (docs/design/list-pages.md).
const CURSOR_ONLY = [
  "accounting.accountLedger", // balances run on from page to page
  "accounting.suggestBankMatches", // worked out for the page's lines
  "events.list", // filtered to the caller while it is read
  "facilityTips.list", // what needs review is worked out while it is read
  "positions.list", // a track of points, not records
];

describe("pages by number", () => {
  it("every list with a cursor takes offset and total and says so, but for the ones named", () => {
    const without: string[] = [];
    for (const methods of Object.values(spec.paths)) {
      const get = methods.get;
      const schema = get?.responses["200"]?.content?.["application/json"]?.schema;
      const named = schema?.$ref ? spec.components.schemas[schema.$ref.split("/").at(-1) ?? ""] : schema;
      const fields = named?.properties;
      if (!get || !fields?.nextCursor) continue;
      const params = (get.parameters ?? []).map((p) => p.name);
      const has = [params.includes("offset"), params.includes("total"), "total" in fields];
      expect(new Set(has).size, get.operationId).toBe(1);
      if (!has[0]) without.push(get.operationId);
    }
    expect(without.sort()).toEqual(CURSOR_ONLY);
  });

  it("reads offset and total, and refuses offset with a cursor", () => {
    const parse = (q: unknown) => listParamsSchema.safeParse(q);
    expect(parse({}).data).toEqual({ limit: 50 });
    expect(parse({ offset: "100", total: "true" }).data).toEqual({ limit: 50, offset: 100, total: true });
    expect(parse({ cursor: "c", total: "false" }).data).toEqual({ limit: 50, cursor: "c", total: false });
    for (const bad of [{ offset: "-1" }, { offset: "1.5" }, { offset: "x" }, { total: "yes" }]) {
      expect(parse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(parse({ cursor: "c", offset: "0" }).success).toBe(false);
    // The rule holds for a list's own query, which extends this one.
    expect(listParamsSchema.extend({}).safeParse({ cursor: "c", offset: "0" }).success).toBe(false);
  });

  it("answers total only when it was counted", () => {
    const byId = (r: { id: string }) => r;
    expect(page({ rows: [{ id: "a" }] }, 1, byId)).toEqual({ items: [{ id: "a" }], nextCursor: null });
    expect(page({ rows: [], total: 0 }, 1, byId)).toEqual({ items: [], nextCursor: null, total: 0 });
  });
});
