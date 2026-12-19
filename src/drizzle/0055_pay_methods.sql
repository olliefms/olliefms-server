-- Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "trip_paid_hours" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"trip_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"hours" numeric(6, 2) NOT NULL,
	CONSTRAINT "trip_paid_hours_trip_id_driver_id_pk" PRIMARY KEY("trip_id","driver_id"),
	CONSTRAINT "trip_paid_hours_range" CHECK ("trip_paid_hours"."hours" >= 0 and "trip_paid_hours"."hours" <= 744)
);
--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "pay_method" text;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "revenue_percent" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "fuel_surcharge_percent" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "accessorial_percent" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "hourly_rate" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "flat_per_trip" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "pay_method" text;--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "revenue_percent" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "fuel_surcharge_percent" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "accessorial_percent" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "hourly_rate" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "flat_per_trip" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "trip" ADD COLUMN "pay_method" text;--> statement-breakpoint
ALTER TABLE "trip" ADD COLUMN "revenue_percent" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "trip" ADD COLUMN "fuel_surcharge_percent" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "trip" ADD COLUMN "accessorial_percent" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "trip" ADD COLUMN "hourly_rate" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "trip" ADD COLUMN "flat_per_trip" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD COLUMN "pay_method" text;--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD COLUMN "revenue_percent" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD COLUMN "fuel_surcharge_percent" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD COLUMN "accessorial_percent" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD COLUMN "hourly_rate" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD COLUMN "flat_per_trip" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "trip_paid_hours" ADD CONSTRAINT "trip_paid_hours_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_paid_hours" ADD CONSTRAINT "trip_paid_hours_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_paid_hours" ADD CONSTRAINT "trip_paid_hours_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_pay_method_known" CHECK ("driver"."pay_method" in ('per_mile', 'percent', 'hourly', 'flat'));--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_pay_percent_range" CHECK ("driver"."revenue_percent" <= 100 and "driver"."fuel_surcharge_percent" <= 100 and "driver"."accessorial_percent" <= 100);--> statement-breakpoint
ALTER TABLE "terminal" ADD CONSTRAINT "terminal_pay_method_known" CHECK ("terminal"."pay_method" in ('per_mile', 'percent', 'hourly', 'flat'));--> statement-breakpoint
ALTER TABLE "terminal" ADD CONSTRAINT "terminal_pay_percent_range" CHECK ("terminal"."revenue_percent" <= 100 and "terminal"."fuel_surcharge_percent" <= 100 and "terminal"."accessorial_percent" <= 100);--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_pay_method_known" CHECK ("trip"."pay_method" in ('per_mile', 'percent', 'hourly', 'flat'));--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_pay_percent_range" CHECK ("trip"."revenue_percent" <= 100 and "trip"."fuel_surcharge_percent" <= 100 and "trip"."accessorial_percent" <= 100);--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD CONSTRAINT "trip_pay_snapshot_pay_method_known" CHECK ("trip_pay_snapshot"."pay_method" in ('per_mile', 'percent', 'hourly', 'flat'));--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD CONSTRAINT "trip_pay_snapshot_pay_percent_range" CHECK ("trip_pay_snapshot"."revenue_percent" <= 100 and "trip_pay_snapshot"."fuel_surcharge_percent" <= 100 and "trip_pay_snapshot"."accessorial_percent" <= 100);--> statement-breakpoint
ALTER TABLE "trip_paid_hours" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "trip_paid_hours" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "trip_paid_hours" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
