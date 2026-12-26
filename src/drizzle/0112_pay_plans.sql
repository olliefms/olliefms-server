CREATE TABLE "pay_plan" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"notes" text,
	"is_default" boolean DEFAULT false NOT NULL,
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
	"pay_frequency" text,
	"pay_period_anchor" date,
	"pay_day_offset_days" integer,
	"per_diem" jsonb,
	"minimum_pay" jsonb,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pay_plan_pay_method_known" CHECK ("pay_plan"."pay_method" in ('per_mile', 'percent', 'hourly', 'flat')),
	CONSTRAINT "pay_plan_pay_percent_range" CHECK ("pay_plan"."revenue_percent" <= 100 and "pay_plan"."fuel_surcharge_percent" <= 100 and "pay_plan"."accessorial_percent" <= 100),
	CONSTRAINT "pay_plan_default_not_archived" CHECK (not ("pay_plan"."is_default" and "pay_plan"."archived_at" is not null)),
	CONSTRAINT "pay_plan_free_dwell_range" CHECK ("pay_plan"."free_dwell_minutes" between 0 and 10080),
	CONSTRAINT "pay_plan_late_grace_range" CHECK ("pay_plan"."late_grace_minutes" between 0 and 1440),
	CONSTRAINT "pay_plan_schedule" CHECK (("pay_plan"."pay_frequency" is null and "pay_plan"."pay_period_anchor" is null and "pay_plan"."pay_day_offset_days" is null)
        or ("pay_plan"."pay_frequency" in ('weekly', 'biweekly', 'semimonthly', 'monthly')
          and "pay_plan"."pay_day_offset_days" between 0 and 31
          and ("pay_plan"."pay_frequency" in ('semimonthly', 'monthly') or "pay_plan"."pay_period_anchor" is not null)))
);
--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "pay_plan_id" uuid;--> statement-breakpoint
ALTER TABLE "fleet" ADD COLUMN "pay_plan_id" uuid;--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "pay_plan_id" uuid;--> statement-breakpoint
ALTER TABLE "pay_plan" ADD CONSTRAINT "pay_plan_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_plan" ADD CONSTRAINT "pay_plan_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pay_plan_name_unique" ON "pay_plan" USING btree (tenant_id,lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "pay_plan_one_default" ON "pay_plan" USING btree (tenant_id,"is_default") WHERE "pay_plan"."is_default";--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_pay_plan_id_pay_plan_id_fk" FOREIGN KEY ("pay_plan_id") REFERENCES "public"."pay_plan"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet" ADD CONSTRAINT "fleet_pay_plan_id_pay_plan_id_fk" FOREIGN KEY ("pay_plan_id") REFERENCES "public"."pay_plan"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "terminal" ADD CONSTRAINT "terminal_pay_plan_id_pay_plan_id_fk" FOREIGN KEY ("pay_plan_id") REFERENCES "public"."pay_plan"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "driver_pay_plan_idx" ON "driver" USING btree ("pay_plan_id");--> statement-breakpoint
CREATE INDEX "fleet_pay_plan_idx" ON "fleet" USING btree ("pay_plan_id");--> statement-breakpoint
CREATE INDEX "terminal_pay_plan_idx" ON "terminal" USING btree ("pay_plan_id");--> statement-breakpoint
ALTER TABLE "pay_plan" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "pay_plan" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "pay_plan" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
