-- Shared rate-limit buckets (RATE_LIMIT_STORE=postgres, src/core/http/pgLimiter.ts).
-- An instance table: the key starts with the tenant, so it has no tenant_id
-- and no row-level security (docs/operations/tenancy.md). UNLOGGED: a crash
-- empties it, which only lets held-back clients through sooner. Not declared
-- in the drizzle schema; only the limiter reads or writes it.
CREATE UNLOGGED TABLE "rate_limit_bucket" (
	"id" text PRIMARY KEY NOT NULL,
	"tokens" double precision NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "rate_limit_bucket_expires" ON "rate_limit_bucket" ("expires_at");
