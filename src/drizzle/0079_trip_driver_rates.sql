-- Rates for one driver of a trip (PC4). A tenant table: tenant_id from the connection, forced row-level security.
CREATE TABLE "trip_driver_rates" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"trip_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"pay_method" text,
	"loaded_rate_per_mile" numeric(8, 4),
	"deadhead_rate_per_mile" numeric(8, 4),
	"extra_stop_fee" numeric(8, 4),
	"detention_rate_per_hour" numeric(8, 4),
	"free_dwell_minutes" integer,
	"late_grace_minutes" integer,
	"tonu_pay" numeric(8, 4),
	"revenue_percent" numeric(8, 4),
	"fuel_surcharge_percent" numeric(8, 4),
	"accessorial_percent" numeric(8, 4),
	"hourly_rate" numeric(8, 4),
	"flat_per_trip" numeric(8, 4),
	CONSTRAINT "trip_driver_rates_trip_id_driver_id_pk" PRIMARY KEY("trip_id","driver_id"),
	CONSTRAINT "trip_driver_rates_pay_method_known" CHECK ("trip_driver_rates"."pay_method" in ('per_mile', 'percent', 'hourly', 'flat')),
	CONSTRAINT "trip_driver_rates_pay_percent_range" CHECK ("trip_driver_rates"."revenue_percent" <= 100 and "trip_driver_rates"."fuel_surcharge_percent" <= 100 and "trip_driver_rates"."accessorial_percent" <= 100),
	CONSTRAINT "trip_driver_rates_free_dwell_range" CHECK ("trip_driver_rates"."free_dwell_minutes" between 0 and 10080),
	CONSTRAINT "trip_driver_rates_late_grace_range" CHECK ("trip_driver_rates"."late_grace_minutes" between 0 and 1440)
);
--> statement-breakpoint
ALTER TABLE "trip_driver_rates" ADD CONSTRAINT "trip_driver_rates_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_driver_rates" ADD CONSTRAINT "trip_driver_rates_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_driver_rates" ADD CONSTRAINT "trip_driver_rates_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "trip_driver_rates_driver_idx" ON "trip_driver_rates" USING btree ("driver_id");--> statement-breakpoint
ALTER TABLE "trip_driver_rates" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "trip_driver_rates" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "trip_driver_rates" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
