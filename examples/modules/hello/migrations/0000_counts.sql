-- Runs with search_path set to mod_hello, so these tables land there.
CREATE TABLE "event_count" (
	"type" text PRIMARY KEY NOT NULL,
	"count" integer NOT NULL DEFAULT 0,
	"last_event_id" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "greeting" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"terminal_id" text NOT NULL UNIQUE,
	"text" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
