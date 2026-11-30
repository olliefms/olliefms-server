import { z } from "zod";
import { DEFAULT_SCOPE_PREFIX, SCOPE_PREFIX_PATTERN } from "./core/auth/prefix.js";

const bool = z.enum(["true", "false"]).transform((v) => v === "true");
const int = (def: number) => z.coerce.number().int().positive().default(def);

// .env files copied from an older .env.example still carry this value.
const OLD_EXAMPLE_SECRET = "change-me-to-at-least-32-random-bytes-please";

const schema = z.object({
  DATABASE_URL: z.string().url(),
  AUTH_SECRET: z
    .string()
    .min(32, "AUTH_SECRET must be at least 32 characters")
    .refine(
      (s) => s !== OLD_EXAMPLE_SECRET,
      "AUTH_SECRET is the old .env.example placeholder; generate one with `openssl rand -base64 32`",
    ),
  PUBLIC_BASE_URL: z
    .string()
    .url()
    .transform((u) => u.replace(/\/+$/, "")),
  RP_ID: z.string().min(1),
  RP_ORIGIN: z.string().url(),
  PORT: int(3000),
  AUTH_LOCAL_SIGNIN: bool.default(true),
  // Set and empty is a choice (plain scope names), so only unset takes the default.
  OIDC_SCOPE_PREFIX: z
    .string()
    .refine(
      (s) => s === "" || SCOPE_PREFIX_PATTERN.test(s),
      `OIDC_SCOPE_PREFIX must be empty or match ${SCOPE_PREFIX_PATTERN.source}`,
    )
    .default(DEFAULT_SCOPE_PREFIX),
});

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`Invalid configuration: ${first?.path.join(".")}: ${first?.message}`);
  }
  const e = parsed.data;
  return {
    databaseUrl: e.DATABASE_URL,
    authSecret: e.AUTH_SECRET,
    publicBaseUrl: e.PUBLIC_BASE_URL,
    rpId: e.RP_ID,
    rpOrigin: e.RP_ORIGIN,
    port: e.PORT,
    authLocalSignIn: e.AUTH_LOCAL_SIGNIN,
    scopePrefix: e.OIDC_SCOPE_PREFIX,
  };
}
