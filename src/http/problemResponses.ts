import { z } from "@hono/zod-openapi";

const forbiddenSchema = z.object({
  type: z.literal("https://olliefms.org/problems/forbidden"),
  title: z.string(),
  status: z.literal(403),
  detail: z.string(),
});

// The same routes on another user's account can also refuse for a scope.
const userForbiddenSchema = forbiddenSchema.extend({
  type: z.enum([
    "https://olliefms.org/problems/forbidden",
    "https://olliefms.org/problems/insufficient_scope",
  ]),
  requiredScope: z.string().optional(),
});

const tooLargeSchema = z.object({
  type: z.literal("https://olliefms.org/problems/payload-too-large"),
  title: z.string(),
  status: z.literal(413),
  detail: z.string(),
});

export const credentialForbiddenResponse = {
  description: "Credential management requires a full user session",
  content: { "application/problem+json": { schema: forbiddenSchema } },
};

export const userCredentialForbiddenResponse = {
  description: "Credential management requires a full user session, or the caller lacks a scope",
  content: { "application/problem+json": { schema: userForbiddenSchema } },
};

export function payloadTooLargeResponse(limit: "64 KiB" | "1 MiB") {
  return {
    description: `Request body exceeds ${limit}`,
    content: { "application/problem+json": { schema: tooLargeSchema } },
  };
}
