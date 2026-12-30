import { z } from "@hono/zod-openapi";
import { optionalLine } from "../fleet/http.js";
import { address, addressInput } from "../http/address.js";

// A customer's fields as a carrier the company is leased to, over HTTP.

export const CarrierProfile = z.object({
  legalName: z.string().nullable().openapi({ description: "The name on its authority" }),
  scac: z.string().nullable(),
  address: address().nullable().openapi({ description: "Where it is based" }),
  phone: z.string().nullable().openapi({ description: "Whom to call on the road" }),
  email: z.string().nullable(),
});

export const carrierIn = z
  .object({
    legalName: optionalLine(200).optional(),
    scac: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2,4}$/, "must be 2 to 4 letters")
      .transform((v) => v.toUpperCase())
      .nullable()
      .optional()
      .openapi({ description: "Standard Carrier Alpha Code, stored uppercase", example: "LRGR" }),
    address: addressInput().nullable().optional().openapi({
      description: "Where it is based; replaces the whole address, null removes it",
    }),
    phone: optionalLine(40).optional(),
    email: z.string().trim().max(254).email().nullable().optional(),
  })
  .strict()
  .openapi({
    description:
      "For a carrier the company is leased to. Its MC and DOT numbers are mcNumber and dotNumber. Only the " +
      "fields given change; null clears all of them",
  });

// The carrier of a lease: the customer, with what it lacks filled in from its
// billing details.
export const Carrier = z.object({
  id: z.string().openapi({ description: "The customer" }),
  name: z.string(),
  legalName: z.string().nullable(),
  mcNumber: z.string().nullable(),
  dotNumber: z.string().nullable(),
  scac: z.string().nullable(),
  address: address().nullable().openapi({ description: "Where it is based, else where its invoices go" }),
  phone: z.string().nullable(),
  email: z.string().nullable(),
});
