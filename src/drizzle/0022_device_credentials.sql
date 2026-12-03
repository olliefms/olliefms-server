CREATE TABLE "device" (
	"id" uuid PRIMARY KEY NOT NULL,
	"truck_id" uuid NOT NULL,
	"name" text NOT NULL,
	"secret_hash" text NOT NULL,
	"scopes" text[] NOT NULL,
	"enrolled_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"secret_rotated_at" timestamp with time zone,
	"last_unlock_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "device_scopes_not_empty" CHECK (cardinality("device"."scopes") > 0)
);
--> statement-breakpoint
CREATE TABLE "device_credential" (
	"id" uuid PRIMARY KEY NOT NULL,
	"device_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_credential_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "device" ADD CONSTRAINT "device_id_principal_id_fk" FOREIGN KEY ("id") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device" ADD CONSTRAINT "device_enrolled_by_principal_id_fk" FOREIGN KEY ("enrolled_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_credential" ADD CONSTRAINT "device_credential_device_id_device_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."device"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_truck_id_idx" ON "device" USING btree ("truck_id");--> statement-breakpoint
CREATE INDEX "device_credential_device_id_idx" ON "device_credential" USING btree ("device_id");