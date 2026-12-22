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
// Returns a new document. Never throws for what a route says, since a module's
// routes are in the document too and it is built at boot: a pattern it cannot
// translate is left out. test/unit/openapi-contract.test.ts holds the core's
// own routes to more: none left out, and none whose operationId is also the
// group of another ("me" beside "me.update"), which a client cannot express.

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
type Document = { paths?: object; components?: object };

// The only flags in use. "i" is written out as both cases of each letter
// range; "u" is JSON Schema's own reading of a pattern already. Undefined for
// any other. Only what follows an anchored pattern's "$" is read as flags.
export function translatePattern(pattern: string): string | undefined {
  const flagged = /^(\^.*\$)\/([dgimsuvy]+)$/s.exec(pattern);
  if (!flagged) return pattern;
  const [, body, flags] = flagged as unknown as [string, string, string];
  let out = body;
  for (const flag of flags) {
    if (flag === "u") continue;
    if (flag === "i" && /^[\^$\\[\]{}0-9a-f,-]*$/.test(out)) {
      out = out.replaceAll("a-f", "a-fA-F");
      continue;
    }
    return undefined;
  }
  return out;
}

function fixPatterns(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(fixPatterns);
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "pattern" && typeof v === "string") {
      const translated = translatePattern(v);
      if (translated !== undefined) out[k] = translated;
    } else {
      out[k] = fixPatterns(v);
    }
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
      if (method !== "get" && op.description?.includes(IDEMPOTENT_SENTENCE)) {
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
