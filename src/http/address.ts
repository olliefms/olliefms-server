import { z } from "@hono/zod-openapi";
import { singleLine } from "./fields.js";

// A postal address in parts, as customers take it. Not a named schema: a
// named one loses null when made nullable in the OpenAPI document.

const optionalLine = (max: number) =>
  z
    .string()
    .max(max)
    .refine((v) => !/\p{Cc}/u.test(v), "must not contain control characters")
    .transform((v) => (v.trim() === "" ? null : v.trim()))
    .nullable()
    .optional()
    .transform((v) => v ?? null);

export const addressInput = () =>
  z
    .object({
      line1: singleLine(200),
      line2: optionalLine(200),
      city: singleLine(100),
      state: singleLine(64)
        .transform((v) => v.toUpperCase())
        .openapi({ description: "A state or province code, such as TN; stored uppercase" }),
      postalCode: optionalLine(20),
      country: z
        .string()
        .regex(/^[A-Za-z]{2}$/, "must be an ISO 3166-1 alpha-2 code")
        .transform((v) => v.toUpperCase())
        .default("US")
        .openapi({ description: "ISO 3166-1 alpha-2; US when left out" }),
    })
    .strict();

export const address = () =>
  z.object({
    line1: z.string(),
    line2: z.string().nullable(),
    city: z.string(),
    state: z.string(),
    postalCode: z.string().nullable(),
    country: z.string(),
  });

export type Address = {
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  postalCode: string | null;
  country: string;
};
