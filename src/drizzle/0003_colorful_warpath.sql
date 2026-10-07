CREATE TABLE "events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"type" text NOT NULL,
	"entity_kind" text NOT NULL,
	"entity_id" text NOT NULL,
	"secondary_kind" text,
	"secondary_id" text,
	"actor_kind" text NOT NULL,
	"actor_id" text,
	"on_behalf_of_user_id" uuid,
	"severity" text DEFAULT 'info' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "events_entity_idx" ON "events" USING btree ("entity_kind","entity_id","id");