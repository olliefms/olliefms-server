-- What a company lets its truck tablets do, and one-time pairing codes
-- (docs/operations/truck-tablets.md). A tablet's scopes now follow the
-- company's choices, so the list stored when it was paired goes. A truck whose
-- tablet could report defects, enter scale tickets or handle documents keeps
-- that as its own choice, since the company default leaves those off.
CREATE TABLE "device_pairing" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"truck_id" uuid NOT NULL,
	"name" text NOT NULL,
	"device_id" uuid,
	"code_hash" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "device_pairing_done" CHECK (("device_pairing"."code_hash" is null) = ("device_pairing"."used_at" is not null or "device_pairing"."cancelled_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "truck_tablet" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"truck_id" uuid PRIMARY KEY NOT NULL,
	"settings" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "truck_tablet_settings_object" CHECK (jsonb_typeof("truck_tablet"."settings") = 'object')
);
--> statement-breakpoint
ALTER TABLE "device" DROP CONSTRAINT "device_scopes_not_empty";--> statement-breakpoint
ALTER TABLE "device_pairing" ADD CONSTRAINT "device_pairing_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_pairing" ADD CONSTRAINT "device_pairing_device_id_device_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."device"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_pairing" ADD CONSTRAINT "device_pairing_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "truck_tablet" ADD CONSTRAINT "truck_tablet_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "device_pairing_code" ON "device_pairing" USING btree (tenant_id,"code_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "device_pairing_waiting" ON "device_pairing" USING btree (tenant_id,"truck_id") WHERE "device_pairing"."code_hash" is not null;--> statement-breakpoint
CREATE INDEX "device_pairing_device_idx" ON "device_pairing" USING btree ("device_id");--> statement-breakpoint
ALTER TABLE "device_pairing" ADD CONSTRAINT "device_pairing_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_pairing" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "device_pairing" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "device_pairing" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "truck_tablet" ADD CONSTRAINT "truck_tablet_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "truck_tablet" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "truck_tablet" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "truck_tablet" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
INSERT INTO "truck_tablet" ("tenant_id", "truck_id", "settings")
SELECT "tenant_id", "truck_id", "settings" FROM (
	SELECT "tenant_id", "truck_id", jsonb_strip_nulls(jsonb_build_object(
		'defects', CASE WHEN bool_or('maintenance:write:self' = ANY("scopes")) THEN true END,
		'scaleTickets', CASE WHEN bool_or('scale-tickets:write:self' = ANY("scopes")) THEN true END,
		'photos', CASE WHEN bool_or('blobs:write:self' = ANY("scopes")) THEN true END
	)) AS "settings"
	FROM "device" WHERE "revoked_at" IS NULL
	GROUP BY "tenant_id", "truck_id"
) held WHERE "settings" <> '{}'::jsonb;--> statement-breakpoint
ALTER TABLE "device" DROP COLUMN "scopes";