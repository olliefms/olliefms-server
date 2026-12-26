CREATE TABLE "bonus_award" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"program_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"key" text NOT NULL,
	"from_day" date NOT NULL,
	"to_day" date NOT NULL,
	"decision" text NOT NULL,
	"computed" numeric(10, 2),
	"amount" numeric(10, 2) NOT NULL,
	"reason" text,
	"result" jsonb NOT NULL,
	"adjustment_id" uuid,
	"decided_by" uuid NOT NULL,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undone_at" timestamp with time zone,
	"undone_by" uuid,
	"undo_reason" text,
	CONSTRAINT "bonus_award_decision_known" CHECK ("bonus_award"."decision" in ('approved', 'declined')),
	CONSTRAINT "bonus_award_span" CHECK ("bonus_award"."to_day" >= "bonus_award"."from_day"),
	CONSTRAINT "bonus_award_paid" CHECK (("bonus_award"."decision" = 'approved') = ("bonus_award"."adjustment_id" is not null)
        and ("bonus_award"."decision" = 'approved') = ("bonus_award"."amount" > 0) and "bonus_award"."amount" >= 0),
	CONSTRAINT "bonus_award_declined_why" CHECK ("bonus_award"."decision" = 'approved' or "bonus_award"."reason" is not null),
	CONSTRAINT "bonus_award_undone_whole" CHECK (("bonus_award"."undone_at" is null) = ("bonus_award"."undone_by" is null) and ("bonus_award"."undone_at" is null) = ("bonus_award"."undo_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "bonus_excuse" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"trip_stop_id" uuid NOT NULL,
	"what" text NOT NULL,
	"reason" text NOT NULL,
	"excused_by" uuid NOT NULL,
	"excused_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bonus_excuse_trip_stop_id_what_pk" PRIMARY KEY("trip_stop_id","what"),
	CONSTRAINT "bonus_excuse_what_known" CHECK ("bonus_excuse"."what" in ('on_time', 'paperwork'))
);
--> statement-breakpoint
CREATE TABLE "bonus_program" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"category" text NOT NULL,
	"description" text,
	"period" text NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bonus_program_category_known" CHECK ("bonus_program"."category" in ('safety', 'performance', 'fuel', 'inspection', 'referral', 'anniversary', 'sign_on', 'other')),
	CONSTRAINT "bonus_program_period_known" CHECK ("bonus_program"."period" in ('month', 'quarter', 'year', 'event')),
	CONSTRAINT "bonus_program_span" CHECK ("bonus_program"."ends_on" >= "bonus_program"."starts_on")
);
--> statement-breakpoint
CREATE TABLE "bonus_program_version" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"program_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"rules" jsonb NOT NULL,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bonus_program_version_program_id_effective_from_pk" PRIMARY KEY("program_id","effective_from")
);
--> statement-breakpoint
CREATE TABLE "driver_measure" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"driver_id" uuid NOT NULL,
	"month" date NOT NULL,
	"measure" text NOT NULL,
	"value" numeric(10, 2) NOT NULL,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "driver_measure_driver_id_month_measure_pk" PRIMARY KEY("driver_id","month","measure"),
	CONSTRAINT "driver_measure_known" CHECK ("driver_measure"."measure" in ('fuel_mpg', 'idle_percent', 'speeding_events', 'hard_braking_events', 'safety_score')),
	CONSTRAINT "driver_measure_month_start" CHECK (extract(day from "driver_measure"."month") = 1),
	CONSTRAINT "driver_measure_range" CHECK ("driver_measure"."value" >= 0 and ("driver_measure"."measure" <> 'fuel_mpg' or "driver_measure"."value" > 0)
        and ("driver_measure"."measure" not in ('idle_percent', 'safety_score') or "driver_measure"."value" <= 100))
);
--> statement-breakpoint
CREATE TABLE "driver_referral" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"driver_id" uuid PRIMARY KEY NOT NULL,
	"referred_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "driver_referral_other" CHECK ("driver_referral"."referred_by" <> "driver_referral"."driver_id")
);
--> statement-breakpoint
CREATE TABLE "driver_safety_record" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"occurred_on" date NOT NULL,
	"finding" text,
	"level" integer,
	"description" text,
	"reference" text,
	"trip_id" uuid,
	"truck_id" uuid,
	"document_id" uuid,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "driver_safety_record_kind_known" CHECK ("driver_safety_record"."kind" in ('accident', 'roadside_inspection', 'violation', 'complaint')),
	CONSTRAINT "driver_safety_record_finding_fits" CHECK ("driver_safety_record"."finding" is null or ((kind = 'accident' and finding in ('preventable', 'not_preventable')) or (kind = 'roadside_inspection' and finding in ('violations', 'clean')) or (kind = 'violation' and finding in ('upheld', 'dismissed')) or (kind = 'complaint' and finding in ('upheld', 'dismissed')))),
	CONSTRAINT "driver_safety_record_level" CHECK ("driver_safety_record"."level" is null or ("driver_safety_record"."kind" = 'roadside_inspection' and "driver_safety_record"."level" between 1 and 8)),
	CONSTRAINT "driver_safety_record_void_whole" CHECK (("driver_safety_record"."voided_at" is null) = ("driver_safety_record"."voided_by" is null) and ("driver_safety_record"."voided_at" is null) = ("driver_safety_record"."void_reason" is null))
);
--> statement-breakpoint
ALTER TABLE "bonus_award" ADD CONSTRAINT "bonus_award_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_award" ADD CONSTRAINT "bonus_award_program_id_bonus_program_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."bonus_program"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_award" ADD CONSTRAINT "bonus_award_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_award" ADD CONSTRAINT "bonus_award_adjustment_id_pay_adjustment_id_fk" FOREIGN KEY ("adjustment_id") REFERENCES "public"."pay_adjustment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_award" ADD CONSTRAINT "bonus_award_decided_by_principal_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_award" ADD CONSTRAINT "bonus_award_undone_by_principal_id_fk" FOREIGN KEY ("undone_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_excuse" ADD CONSTRAINT "bonus_excuse_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_excuse" ADD CONSTRAINT "bonus_excuse_trip_stop_id_trip_stop_id_fk" FOREIGN KEY ("trip_stop_id") REFERENCES "public"."trip_stop"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_excuse" ADD CONSTRAINT "bonus_excuse_excused_by_principal_id_fk" FOREIGN KEY ("excused_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_program" ADD CONSTRAINT "bonus_program_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_program" ADD CONSTRAINT "bonus_program_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_program_version" ADD CONSTRAINT "bonus_program_version_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_program_version" ADD CONSTRAINT "bonus_program_version_program_id_bonus_program_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."bonus_program"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bonus_program_version" ADD CONSTRAINT "bonus_program_version_updated_by_principal_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_measure" ADD CONSTRAINT "driver_measure_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_measure" ADD CONSTRAINT "driver_measure_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_measure" ADD CONSTRAINT "driver_measure_updated_by_principal_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_referral" ADD CONSTRAINT "driver_referral_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_referral" ADD CONSTRAINT "driver_referral_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_referral" ADD CONSTRAINT "driver_referral_referred_by_driver_id_fk" FOREIGN KEY ("referred_by") REFERENCES "public"."driver"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_referral" ADD CONSTRAINT "driver_referral_updated_by_principal_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_safety_record" ADD CONSTRAINT "driver_safety_record_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_safety_record" ADD CONSTRAINT "driver_safety_record_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_safety_record" ADD CONSTRAINT "driver_safety_record_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_safety_record" ADD CONSTRAINT "driver_safety_record_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_safety_record" ADD CONSTRAINT "driver_safety_record_document_id_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."document"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_safety_record" ADD CONSTRAINT "driver_safety_record_voided_by_principal_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_safety_record" ADD CONSTRAINT "driver_safety_record_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bonus_award_once" ON "bonus_award" USING btree ("program_id","driver_id","key") WHERE "bonus_award"."undone_at" is null;--> statement-breakpoint
CREATE INDEX "bonus_award_driver_idx" ON "bonus_award" USING btree ("driver_id","to_day");--> statement-breakpoint
CREATE UNIQUE INDEX "bonus_award_adjustment" ON "bonus_award" USING btree ("adjustment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bonus_program_name" ON "bonus_program" USING btree (tenant_id,lower("name"));--> statement-breakpoint
CREATE INDEX "driver_measure_month_idx" ON "driver_measure" USING btree ("month");--> statement-breakpoint
CREATE INDEX "driver_referral_by_idx" ON "driver_referral" USING btree ("referred_by");--> statement-breakpoint
CREATE INDEX "driver_safety_record_driver_idx" ON "driver_safety_record" USING btree ("driver_id","occurred_on");--> statement-breakpoint
CREATE INDEX "driver_safety_record_trip_idx" ON "driver_safety_record" USING btree ("trip_id");--> statement-breakpoint
CREATE INDEX "driver_safety_record_truck_idx" ON "driver_safety_record" USING btree ("truck_id");--> statement-breakpoint
CREATE INDEX "driver_safety_record_document_idx" ON "driver_safety_record" USING btree ("document_id");--> statement-breakpoint
ALTER TABLE "bonus_award" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bonus_award" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bonus_award" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "bonus_excuse" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bonus_excuse" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bonus_excuse" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "bonus_program" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bonus_program" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bonus_program" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "bonus_program_version" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bonus_program_version" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bonus_program_version" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "driver_measure" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "driver_measure" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "driver_measure" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "driver_referral" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "driver_referral" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "driver_referral" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "driver_safety_record" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "driver_safety_record" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "driver_safety_record" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));