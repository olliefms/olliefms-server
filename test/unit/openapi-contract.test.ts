import { describe, expect, it } from "vitest";
import {
  annotateContract,
  IDEMPOTENCY_KEY_PARAMETER,
  translatePattern,
} from "../../src/http/openapiContract.js";
import { stubApp } from "../helpers/stubApp.js";

type Op = {
  operationId: string;
  description?: string;
  parameters?: Array<{ in: string; name: string }>;
  requestBody?: { content: Record<string, unknown> };
  "x-idempotent"?: boolean;
};

describe("translatePattern", () => {
  it("writes /i out as both cases and drops /u", () => {
    expect(translatePattern("^[0-9a-f]{8}-[0-9a-f]{4}$/i")).toBe("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}$");
    expect(translatePattern("^[^\\p{Cc}]+$/u")).toBe("^[^\\p{Cc}]+$");
    expect(translatePattern("^[a-z]+$")).toBe("^[a-z]+$");
  });

  it("refuses a flagged pattern it cannot translate", () => {
    expect(() => translatePattern("^[a-z]+$/i")).toThrow(/cannot translate/);
    expect(() => translatePattern("^a.b$/s")).toThrow(/cannot translate/);
  });
});

describe("annotateContract", () => {
  const doc = () => ({
    paths: {
      "/x": {
        post: { operationId: "x.create", description: "Makes one. Accepts Idempotency-Key." },
        get: { operationId: "x.list", description: "Lists them." },
      },
      "/y": { post: { operationId: "y.upload" } },
    },
  });

  it("marks idempotent operations and declares the header", () => {
    const out = annotateContract(doc());
    const create = out.paths["/x"].post as Op;
    expect(create["x-idempotent"]).toBe(true);
    expect(create.parameters).toEqual([IDEMPOTENCY_KEY_PARAMETER]);
    expect((out.paths["/x"].get as Op)["x-idempotent"]).toBeUndefined();
  });

  it("adds request bodies by operation id and refuses unknown ones", () => {
    const body = { content: { "multipart/form-data": {} } };
    expect((annotateContract(doc(), { "y.upload": body }).paths["/y"].post as Op).requestBody).toBe(body);
    expect(() => annotateContract(doc(), { "nope.op": body })).toThrow(/unknown operations: nope.op/);
  });

  it("refuses a GET that claims an Idempotency-Key", () => {
    const bad = { paths: { "/z": { get: { operationId: "z", description: "Accepts Idempotency-Key." } } } };
    expect(() => annotateContract(bad)).toThrow(/GET that accepts/);
  });
});

describe("the served document", () => {
  it("states idempotency, the upload body and plain patterns", async () => {
    const res = await stubApp().request("/openapi.json");
    const text = await res.text();
    expect(text).not.toMatch(/"pattern":"[^"]*\/[a-z]+"/);
    const doc = JSON.parse(text) as { paths: Record<string, Record<string, Op>> };
    const ops = Object.values(doc.paths).flatMap((item) => Object.values(item));
    for (const op of ops) {
      const claims = op.description?.includes("Accepts Idempotency-Key.") ?? false;
      expect(op["x-idempotent"] === true, op.operationId).toBe(claims);
      expect(op.parameters?.some((p) => p.in === "header" && p.name === "Idempotency-Key") ?? false).toBe(
        claims,
      );
    }
    const upload = ops.find((op) => op.operationId === "documents.create");
    expect(Object.keys(upload?.requestBody?.content ?? {})).toEqual(["multipart/form-data"]);
  });
});
