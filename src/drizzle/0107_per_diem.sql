CREATE TABLE "driver_away_day" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"driver_id" uuid NOT NULL,
	"day" date NOT NULL,
	"found" text,
	"unclear" boolean DEFAULT false NOT NULL,
	"away_from" timestamp with time zone NOT NULL,
	"away_to" timestamp with time zone NOT NULL,
	"place" text,
	"lat" double precision,
	"lng" double precision,
	"jurisdiction" text,
	"trip_id" uuid,
	"correction" text,
	"correction_reason" text,
	"corrected_by" uuid,
	"corrected_at" timestamp with time zone,
	"settlement_id" uuid,
	"settled_method" text,
	"counted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "driver_away_day_driver_id_day_pk" PRIMARY KEY("driver_id","day"),
	CONSTRAINT "driver_away_day_found_known" CHECK ("driver_away_day"."found" in ('leaving', 'full', 'returning')),
	CONSTRAINT "driver_away_day_correction_known" CHECK ("driver_away_day"."correction" in ('none', 'leaving', 'full', 'returning')),
	CONSTRAINT "driver_away_day_something" CHECK ("driver_away_day"."found" is not null or "driver_away_day"."correction" is not null),
	CONSTRAINT "driver_away_day_correction_whole" CHECK (("driver_away_day"."correction" is null) = ("driver_away_day"."correction_reason" is null)
        and ("driver_away_day"."correction" is null) = ("driver_away_day"."corrected_by" is null)
        and ("driver_away_day"."correction" is null) = ("driver_away_day"."corrected_at" is null)),
	CONSTRAINT "driver_away_day_settled_whole" CHECK (("driver_away_day"."settlement_id" is null) = ("driver_away_day"."settled_method" is null)),
	CONSTRAINT "driver_away_day_span" CHECK ("driver_away_day"."away_to" >= "driver_away_day"."away_from")
);
--> statement-breakpoint
CREATE TABLE "per_diem_terms" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"terminal_id" uuid,
	"driver_id" uuid,
	"method" text,
	"daily_amount" numeric(8, 2),
	"amount_per_mile" numeric(8, 4),
	"leaving_share" integer,
	"returning_share" integer,
	"starts_on" date,
	"home_miles" integer,
	"home_facility_id" uuid,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "per_diem_terms_one_level" CHECK ("per_diem_terms"."terminal_id" is null or "per_diem_terms"."driver_id" is null),
	CONSTRAINT "per_diem_terms_method_known" CHECK ("per_diem_terms"."method" in ('none', 'per_day', 'per_mile')),
	CONSTRAINT "per_diem_terms_amounts" CHECK ("per_diem_terms"."daily_amount" > 0 and "per_diem_terms"."amount_per_mile" > 0),
	CONSTRAINT "per_diem_terms_shares" CHECK ("per_diem_terms"."leaving_share" in (0, 50, 75, 100) and "per_diem_terms"."returning_share" in (0, 50, 75, 100)),
	CONSTRAINT "per_diem_terms_home_miles" CHECK ("per_diem_terms"."home_miles" between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "settlement_line" DROP CONSTRAINT "settlement_line_kind_known";--> statement-breakpoint
ALTER TABLE "driver_away_day" ADD CONSTRAINT "driver_away_day_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_away_day" ADD CONSTRAINT "driver_away_day_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_away_day" ADD CONSTRAINT "driver_away_day_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_away_day" ADD CONSTRAINT "driver_away_day_corrected_by_principal_id_fk" FOREIGN KEY ("corrected_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_away_day" ADD CONSTRAINT "driver_away_day_settlement_id_settlement_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."settlement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "per_diem_terms" ADD CONSTRAINT "per_diem_terms_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "per_diem_terms" ADD CONSTRAINT "per_diem_terms_terminal_id_terminal_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminal"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "per_diem_terms" ADD CONSTRAINT "per_diem_terms_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "per_diem_terms" ADD CONSTRAINT "per_diem_terms_home_facility_id_facility_id_fk" FOREIGN KEY ("home_facility_id") REFERENCES "public"."facility"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "per_diem_terms" ADD CONSTRAINT "per_diem_terms_updated_by_principal_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "driver_away_day_settlement_idx" ON "driver_away_day" USING btree ("settlement_id");--> statement-breakpoint
CREATE INDEX "driver_away_day_trip_idx" ON "driver_away_day" USING btree ("trip_id");--> statement-breakpoint
CREATE UNIQUE INDEX "per_diem_terms_once" ON "per_diem_terms" USING btree (tenant_id,coalesce("terminal_id", "driver_id", '00000000-0000-0000-0000-000000000000'::uuid));--> statement-breakpoint
CREATE INDEX "per_diem_terms_terminal_idx" ON "per_diem_terms" USING btree ("terminal_id");--> statement-breakpoint
CREATE INDEX "per_diem_terms_driver_idx" ON "per_diem_terms" USING btree ("driver_id");--> statement-breakpoint
CREATE INDEX "per_diem_terms_home_idx" ON "per_diem_terms" USING btree ("home_facility_id");--> statement-breakpoint
ALTER TABLE "settlement_line" ADD CONSTRAINT "settlement_line_kind_known" CHECK ("settlement_line"."kind" in ('trip_pay', 'reimbursement', 'expense_deduction', 'adjustment', 'deduction', 'carried_balance', 'per_diem', 'per_diem_excess'));--> statement-breakpoint
ALTER TABLE "driver_away_day" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "driver_away_day" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "driver_away_day" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "per_diem_terms" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "per_diem_terms" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "per_diem_terms" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
-- Books opened before this migration get the account for per diem and its rule.
INSERT INTO ledger_account (tenant_id, id, number, name, type, description)
SELECT b.tenant_id, gen_random_uuid(),
  CASE WHEN EXISTS (SELECT 1 FROM ledger_account a WHERE a.tenant_id = b.tenant_id AND lower(a.number) = '5320')
    THEN '5320-' || left(gen_random_uuid()::text, 6) ELSE '5320' END,
  'Driver per diem', 'expense', 'Meal money for days away, up to the IRS limit; kept apart because only part of it is deductible'
FROM accounting_book b--> statement-breakpoint
INSERT INTO posting_rule (tenant_id, key, effective_from, account_id)
SELECT DISTINCT ON (tenant_id) tenant_id, 'driver_per_diem', DATE '0001-01-01', id FROM ledger_account
WHERE name = 'Driver per diem' AND number LIKE '5320%' ORDER BY tenant_id, created_at DESC
