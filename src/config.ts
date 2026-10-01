import { z } from "zod";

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
  DATA_DIR: z.string().default("./data"),
  ROLE: z.enum(["all", "serve", "work"]).default("all"),
  PIPELINE_CONCURRENCY: int(1),
  BLOB_PRESIGN_TTL_SECS: int(300),
  POSITION_RETENTION_DAYS: int(90),
  DEVICE_QUIET_MINUTES: int(30),
  MCP_RESOURCE_URL: z.string().url().optional(),
  ORS_API_KEY: z.string().optional(),
  OLLAMA_BASE_URL: z.string().url().default("http://localhost:11434"),
  MODEL_PROVIDER: z.enum(["ollama"]).default("ollama"),
  AUTH_LOCAL_SIGNIN: bool.default("true"),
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
    dataDir: e.DATA_DIR,
    role: e.ROLE,
    pipelineConcurrency: e.PIPELINE_CONCURRENCY,
    blobPresignTtlSecs: e.BLOB_PRESIGN_TTL_SECS,
    positionRetentionDays: e.POSITION_RETENTION_DAYS,
    deviceQuietMinutes: e.DEVICE_QUIET_MINUTES,
    mcpResourceUrl: e.MCP_RESOURCE_URL,
    orsApiKey: e.ORS_API_KEY,
    ollamaBaseUrl: e.OLLAMA_BASE_URL,
    modelProvider: e.MODEL_PROVIDER,
    authLocalSignIn: e.AUTH_LOCAL_SIGNIN,
  };
}
