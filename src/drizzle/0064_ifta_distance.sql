-- Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "ifta_crossing" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"truck_id" uuid NOT NULL,
	"day" date NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"from_jurisdiction" text NOT NULL,
	"to_jurisdiction" text NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"odometer" numeric(10, 1),
	"estimated" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ifta_gps_day" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"truck_id" uuid NOT NULL,
	"day" date NOT NULL,
	"fixes" integer NOT NULL,
	"gaps" integer NOT NULL,
	"jumps" integer NOT NULL,
	"miles" numeric(9, 1) NOT NULL,
	"estimated_miles" numeric(9, 1) NOT NULL,
	"odometer_miles" numeric(9, 1) NOT NULL,
	"first_fix_at" timestamp with time zone,
	"last_fix_at" timestamp with time zone,
	"odometer_start" numeric(10, 1),
	"odometer_end" numeric(10, 1),
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ifta_gps_miles" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"truck_id" uuid NOT NULL,
	"day" date NOT NULL,
	"jurisdiction" text NOT NULL,
	"miles" numeric(9, 2) NOT NULL,
	"estimated_miles" numeric(9, 2) NOT NULL,
	CONSTRAINT "ifta_gps_miles_range" CHECK ("ifta_gps_miles"."miles" >= 0 and "ifta_gps_miles"."estimated_miles" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ifta_profile" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"base_jurisdiction" text NOT NULL,
	"license_record_id" uuid,
	"notes" text,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ifta_profile_base_format" CHECK ("ifta_profile"."base_jurisdiction" ~ '^[A-Z]{2}$')
);
--> statement-breakpoint
CREATE TABLE "ifta_trip_sheet" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"truck_id" uuid NOT NULL,
	"driver_id" uuid,
	"start_on" date NOT NULL,
	"end_on" date NOT NULL,
	"origin" text,
	"destination" text,
	"route" text,
	"odometer_start" numeric(10, 1),
	"odometer_end" numeric(10, 1),
	"notes" text,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ifta_trip_sheet_dates" CHECK ("ifta_trip_sheet"."start_on" <= "ifta_trip_sheet"."end_on"),
	CONSTRAINT "ifta_trip_sheet_odometer" CHECK ("ifta_trip_sheet"."odometer_start" is null or "ifta_trip_sheet"."odometer_end" is null or "ifta_trip_sheet"."odometer_end" >= "ifta_trip_sheet"."odometer_start")
);
--> statement-breakpoint
CREATE TABLE "ifta_trip_sheet_line" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"sheet_id" uuid NOT NULL,
	"jurisdiction" text NOT NULL,
	"miles" numeric(9, 1) NOT NULL,
	"exempt_miles" numeric(9, 1) DEFAULT '0' NOT NULL,
	"exempt_reason" text,
	"position" integer NOT NULL,
	CONSTRAINT "ifta_trip_sheet_line_miles" CHECK ("ifta_trip_sheet_line"."miles" >= 0 and "ifta_trip_sheet_line"."exempt_miles" >= 0),
	CONSTRAINT "ifta_trip_sheet_line_exempt" CHECK ("ifta_trip_sheet_line"."exempt_miles" <= "ifta_trip_sheet_line"."miles"),
	CONSTRAINT "ifta_trip_sheet_line_reason" CHECK ("ifta_trip_sheet_line"."exempt_miles" = 0 or "ifta_trip_sheet_line"."exempt_reason" is not null)
);
--> statement-breakpoint
ALTER TABLE "truck" ADD COLUMN "ifta_coverage" text DEFAULT 'own' NOT NULL;--> statement-breakpoint
ALTER TABLE "truck" ADD COLUMN "axles" integer;--> statement-breakpoint
ALTER TABLE "truck" ADD COLUMN "registered_weight_lbs" integer;--> statement-breakpoint
ALTER TABLE "ifta_crossing" ADD CONSTRAINT "ifta_crossing_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_crossing" ADD CONSTRAINT "ifta_crossing_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_gps_day" ADD CONSTRAINT "ifta_gps_day_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_gps_day" ADD CONSTRAINT "ifta_gps_day_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_gps_miles" ADD CONSTRAINT "ifta_gps_miles_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_gps_miles" ADD CONSTRAINT "ifta_gps_miles_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_profile" ADD CONSTRAINT "ifta_profile_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_profile" ADD CONSTRAINT "ifta_profile_license_record_id_compliance_record_id_fk" FOREIGN KEY ("license_record_id") REFERENCES "public"."compliance_record"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_profile" ADD CONSTRAINT "ifta_profile_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_profile" ADD CONSTRAINT "ifta_profile_updated_by_principal_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_trip_sheet" ADD CONSTRAINT "ifta_trip_sheet_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_trip_sheet" ADD CONSTRAINT "ifta_trip_sheet_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_trip_sheet" ADD CONSTRAINT "ifta_trip_sheet_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_trip_sheet" ADD CONSTRAINT "ifta_trip_sheet_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_trip_sheet_line" ADD CONSTRAINT "ifta_trip_sheet_line_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_trip_sheet_line" ADD CONSTRAINT "ifta_trip_sheet_line_sheet_id_ifta_trip_sheet_id_fk" FOREIGN KEY ("sheet_id") REFERENCES "public"."ifta_trip_sheet"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ifta_crossing_truck_idx" ON "ifta_crossing" USING btree ("tenant_id","truck_id","day");--> statement-breakpoint
CREATE UNIQUE INDEX "ifta_gps_day_once" ON "ifta_gps_day" USING btree ("tenant_id","truck_id","day");--> statement-breakpoint
CREATE INDEX "ifta_gps_day_day_idx" ON "ifta_gps_day" USING btree ("tenant_id","day");--> statement-breakpoint
CREATE UNIQUE INDEX "ifta_gps_miles_once" ON "ifta_gps_miles" USING btree ("tenant_id","truck_id","day","jurisdiction");--> statement-breakpoint
CREATE UNIQUE INDEX "ifta_profile_one" ON "ifta_profile" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "ifta_trip_sheet_truck_idx" ON "ifta_trip_sheet" USING btree ("tenant_id","truck_id","start_on");--> statement-breakpoint
CREATE UNIQUE INDEX "ifta_trip_sheet_line_once" ON "ifta_trip_sheet_line" USING btree ("tenant_id","sheet_id","jurisdiction");--> statement-breakpoint
CREATE INDEX "position_untrucked_idx" ON "position" USING btree ("recorded_at") WHERE "position"."truck_id" is null;--> statement-breakpoint
CREATE INDEX "position_received_idx" ON "position" USING btree ("received_at");--> statement-breakpoint
ALTER TABLE "truck" ADD CONSTRAINT "truck_ifta_coverage_known" CHECK ("truck"."ifta_coverage" in ('own', 'carrier', 'none'));--> statement-breakpoint
ALTER TABLE "truck" ADD CONSTRAINT "truck_axles_range" CHECK ("truck"."axles" between 1 and 20);--> statement-breakpoint
ALTER TABLE "truck" ADD CONSTRAINT "truck_registered_weight_range" CHECK ("truck"."registered_weight_lbs" between 1 and 200000);--> statement-breakpoint
ALTER TABLE "ifta_profile" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ifta_profile" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ifta_profile" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "ifta_gps_day" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ifta_gps_day" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ifta_gps_day" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "ifta_gps_miles" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ifta_gps_miles" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ifta_gps_miles" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "ifta_crossing" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ifta_crossing" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ifta_crossing" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "ifta_trip_sheet" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ifta_trip_sheet" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ifta_trip_sheet" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "ifta_trip_sheet_line" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ifta_trip_sheet_line" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ifta_trip_sheet_line" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))