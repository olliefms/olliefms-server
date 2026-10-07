import { z } from "@hono/zod-openapi";

const forbiddenSchema = z.object({
  type: z.literal("https://olliefms.org/problems/forbidden"),
  title: z.string(),
  status: z.literal(403),
  detail: z.string(),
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

export function payloadTooLargeResponse(limit: "64 KiB" | "1 MiB") {
  return {
    description: `Request body exceeds ${limit}`,
    content: { "application/problem+json": { schema: tooLargeSchema } },
  };
}
