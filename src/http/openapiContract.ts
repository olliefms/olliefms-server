// Facts about the HTTP contract that route definitions state in prose or
// cannot state at all, written into the OpenAPI document in machine-readable
// form for client generators (olliefms/olliefms-sdk):
//
//   x-idempotent: true and an Idempotency-Key header parameter on every
//     operation whose description says it accepts one;
//   request bodies a route cannot declare without the framework validating
//     them (the multipart document upload), given by operationId;
//   regex patterns without the JavaScript flag suffix ("/i", "/u") the schema
//     library leaves on them, which no JSON Schema validator understands.
//
// Returns a new document. Throws for a pattern it cannot translate, so a new
// flagged regex is noticed when the document is built.

const METHODS = new Set(["get", "put", "post", "delete", "patch"]);
export const IDEMPOTENT_SENTENCE = "Accepts Idempotency-Key.";

export const IDEMPOTENCY_KEY_PARAMETER = {
  in: "header",
  name: "Idempotency-Key",
  required: false,
  description:
    "Any unique string. A repeat with the same key within 24 hours, by the same principal, gets the first " +
    "response instead of running again. 409 idempotency-in-progress while the first is still running; " +
    "422 idempotency-mismatch when the caller may not see the recorded response.",
  schema: { type: "string", minLength: 1 },
} as const;

type Operation = {
  operationId?: string;
  description?: string;
  parameters?: unknown[];
  requestBody?: unknown;
  [k: string]: unknown;
};
type Document = { paths?: object };

// The only flags in use. "i" is written out as both cases of each letter
// range; "u" is JSON Schema's own reading of a pattern already.
export function translatePattern(pattern: string): string {
  const flagged = /^(.*)\/([a-z]+)$/s.exec(pattern);
  if (!flagged || !pattern.startsWith("^")) return pattern;
  const [, body, flags] = flagged as unknown as [string, string, string];
  let out = body;
  for (const flag of flags) {
    if (flag === "u") continue;
    if (flag === "i" && /^[\^$\\[\]{}0-9a-f,-]*$/.test(out)) {
      out = out.replaceAll("a-f", "a-fA-F");
      continue;
    }
    throw new Error(`openapi: cannot translate the /${flags} flags of pattern ${pattern}`);
  }
  return out;
}

function fixPatterns(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(fixPatterns);
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    out[k] = k === "pattern" && typeof v === "string" ? translatePattern(v) : fixPatterns(v);
  }
  return out;
}

export function annotateContract<D extends Document>(
  document: D,
  requestBodies: Record<string, object> = {},
): D {
  const doc = fixPatterns(document) as D;
  const unused = new Set(Object.keys(requestBodies));
  for (const item of Object.values((doc.paths ?? {}) as Record<string, Record<string, unknown>>)) {
    for (const [method, value] of Object.entries(item)) {
      if (!METHODS.has(method)) continue;
      const op = value as Operation;
      if (op.description?.includes(IDEMPOTENT_SENTENCE)) {
        if (method === "get")
          throw new Error(`openapi: ${op.operationId} is a GET that accepts Idempotency-Key`);
        op["x-idempotent"] = true;
        op.parameters = [...(op.parameters ?? []), IDEMPOTENCY_KEY_PARAMETER];
      }
      const body = op.operationId ? requestBodies[op.operationId] : undefined;
      if (body) {
        if (op.requestBody) throw new Error(`openapi: ${op.operationId} already declares a request body`);
        op.requestBody = body;
        unused.delete(op.operationId as string);
      }
    }
  }
  if (unused.size)
    throw new Error(`openapi: request bodies for unknown operations: ${[...unused].join(", ")}`);
  return doc;
}
