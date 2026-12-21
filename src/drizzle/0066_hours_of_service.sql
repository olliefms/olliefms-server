-- Hours entered for planning (HS2). Tenant table: tenant_id from the connection, forced row-level security.
CREATE TABLE "driver_hours" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"as_of" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"drive_minutes" integer NOT NULL,
	"window_minutes" integer NOT NULL,
	"cycle_minutes" integer NOT NULL,
	"break_minutes" integer,
	"resting_since" timestamp with time zone,
	"recap_minutes" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"source" text NOT NULL,
	"notes" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "driver_hours_status_known" CHECK ("driver_hours"."status" in ('off_duty', 'sleeper', 'driving', 'on_duty')),
	CONSTRAINT "driver_hours_source_known" CHECK ("driver_hours"."source" in ('driver', 'device', 'office')),
	CONSTRAINT "driver_hours_drive_range" CHECK ("driver_hours"."drive_minutes" between 0 and 660),
	CONSTRAINT "driver_hours_window_range" CHECK ("driver_hours"."window_minutes" between 0 and 840),
	CONSTRAINT "driver_hours_cycle_range" CHECK ("driver_hours"."cycle_minutes" between 0 and 4200),
	CONSTRAINT "driver_hours_break_range" CHECK ("driver_hours"."break_minutes" between 0 and 480),
	CONSTRAINT "driver_hours_resting" CHECK ("driver_hours"."resting_since" is null or ("driver_hours"."status" in ('off_duty', 'sleeper') and "driver_hours"."resting_since" <= "driver_hours"."as_of")),
	CONSTRAINT "driver_hours_recap_size" CHECK (cardinality("driver_hours"."recap_minutes") <= 8)
);
--> statement-breakpoint
ALTER TABLE "driver_hours" ADD CONSTRAINT "driver_hours_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_hours" ADD CONSTRAINT "driver_hours_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "driver_hours_latest_idx" ON "driver_hours" USING btree ("driver_id","as_of","id");--> statement-breakpoint
ALTER TABLE "driver_hours" ADD CONSTRAINT "driver_hours_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_hours" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "driver_hours" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "driver_hours" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
