CREATE TABLE "idempotency_keys" (
	"key" text NOT NULL,
	"principal_id" text NOT NULL,
	"method" text NOT NULL,
	"path" text NOT NULL,
	"status" integer NOT NULL,
	"body" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_key_principal_id_pk" PRIMARY KEY("key","principal_id")
);
