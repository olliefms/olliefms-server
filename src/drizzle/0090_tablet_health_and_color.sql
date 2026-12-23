-- What a tablet last said about itself, and the company's main color
-- (docs/operations/truck-tablets.md, docs/operations/email-and-branding.md).
CREATE TABLE "device_health" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"device_id" uuid PRIMARY KEY NOT NULL,
	"battery_percent" integer,
	"on_power" boolean,
	"app_version" text NOT NULL,
	"os_version" text,
	"unsent" integer,
	"reported_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_health_battery_range" CHECK ("device_health"."battery_percent" between 0 and 100),
	CONSTRAINT "device_health_unsent_range" CHECK ("device_health"."unsent" >= 0)
);
--> statement-breakpoint
ALTER TABLE "tenant_brand" ADD COLUMN "main_color" text;--> statement-breakpoint
ALTER TABLE "device_health" ADD CONSTRAINT "device_health_device_id_device_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."device"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_brand" ADD CONSTRAINT "tenant_brand_main_color" CHECK ("tenant_brand"."main_color" ~ '^#[0-9a-f]{6}$');--> statement-breakpoint
ALTER TABLE "device_health" ADD CONSTRAINT "device_health_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_health" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "device_health" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "device_health" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));
