CREATE TABLE "module_connect_state" (
	"state_hash" text PRIMARY KEY NOT NULL,
	"module" text NOT NULL,
	"principal_id" uuid NOT NULL,
	"return_to" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "module_state" (
	"name" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"credentials" text,
	"connection_status" text DEFAULT 'not_connected' NOT NULL,
	"connection_account" text,
	"connection_error" text,
	"connected_at" timestamp with time zone,
	"event_cursor" bigint,
	"delivery_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "module_state_name" CHECK ("module_state"."name" ~ '^[a-z][a-z0-9_]{0,31}$'),
	CONSTRAINT "module_state_connection" CHECK ("module_state"."connection_status" IN ('not_connected', 'connected', 'error') AND (("module_state"."connection_status" = 'not_connected') = ("module_state"."credentials" IS NULL)))
);
--> statement-breakpoint
ALTER TABLE "module_connect_state" ADD CONSTRAINT "module_connect_state_module_module_state_name_fk" FOREIGN KEY ("module") REFERENCES "public"."module_state"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "module_connect_state" ADD CONSTRAINT "module_connect_state_principal_id_principal_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "module_connect_state_expires_idx" ON "module_connect_state" USING btree ("expires_at");