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

  it("gives nothing for flags it cannot translate, and the document leaves the pattern out", () => {
    expect(translatePattern("^[a-z]+$/i")).toBeUndefined();
    expect(translatePattern("^a.b$/s")).toBeUndefined();
    const doc = { components: { schemas: { A: { type: "string", pattern: "^a.b$/s" } } } };
    expect(annotateContract(doc)).toEqual({ components: { schemas: { A: { type: "string" } } } });
  });

  it("does not take the end of a path for flags", () => {
    expect(translatePattern("^/v1/sum")).toBe("^/v1/sum");
    expect(translatePattern("^https://[^/]+/my")).toBe("^https://[^/]+/my");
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

  it("never marks a GET", () => {
    const get = { paths: { "/z": { get: { operationId: "z", description: "Accepts Idempotency-Key." } } } };
    expect((annotateContract(get).paths["/z"].get as Op)["x-idempotent"]).toBeUndefined();
  });
});

describe("the served document", () => {
  it("states idempotency, the upload body and plain patterns", async () => {
    const res = await stubApp().request("/openapi.json");
    const text = await res.text();
    expect(text).not.toMatch(/"pattern":"[^"]*\$\/[a-z]+"/);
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

  // A client sends no key where none is declared, and a refund repeated without
  // one is paid twice.
  it("says so wherever a key is honoured", async () => {
    const doc = (await (await stubApp().request("/openapi.json")).json()) as {
      paths: Record<string, Record<string, Op & { responses?: Record<string, { description?: string }> }>>;
    };
    const silent = Object.values(doc.paths)
      .flatMap((item) => Object.values(item))
      .filter((op) => op.responses?.[422]?.description?.includes("idempotency-mismatch"))
      .filter((op) => !op["x-idempotent"])
      .map((op) => op.operationId);
    // Repeats of a position are ignored by its recordedAt: a key adds nothing.
    expect(silent).toEqual(["positions.send"]);
  });

  it("names no operation after a group of operations", async () => {
    const doc = (await (await stubApp().request("/openapi.json")).json()) as {
      paths: Record<string, Record<string, Op>>;
    };
    const ids = Object.values(doc.paths).flatMap((item) => Object.values(item).map((op) => op.operationId));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => ids.some((other) => other.startsWith(`${id}.`)))).toEqual([]);
  });

  it("keeps every pattern the core's routes declare", () => {
    const seen: string[] = [];
    const walk = (node: unknown): void => {
      if (node === null || typeof node !== "object") return;
      for (const [k, v] of Object.entries(node)) {
        if (k === "pattern" && typeof v === "string") seen.push(v);
        else walk(v);
      }
    };
    walk(stubApp().getOpenAPI31Document({ openapi: "3.1.0", info: { title: "olliefms", version: "test" } }));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((p) => translatePattern(p) === undefined)).toEqual([]);
  });
});
