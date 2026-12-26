CREATE TABLE "minimum_pay_terms" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"terminal_id" uuid,
	"driver_id" uuid,
	"basis" text NOT NULL,
	"amount" numeric(10, 2),
	"miles" integer,
	"rate_per_mile" numeric(8, 4),
	"per" text NOT NULL,
	"days_per_week" integer NOT NULL,
	"when_missed" text NOT NULL,
	"counts_empty_miles" boolean NOT NULL,
	"counts_stop_pay" boolean NOT NULL,
	"counts_other_pay" boolean NOT NULL,
	"counts_bonuses" boolean NOT NULL,
	"credits_later_trips" boolean NOT NULL,
	"starts_on" date NOT NULL,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "minimum_pay_terms_one_level" CHECK ("minimum_pay_terms"."terminal_id" is null or "minimum_pay_terms"."driver_id" is null),
	CONSTRAINT "minimum_pay_terms_basis_known" CHECK ("minimum_pay_terms"."basis" in ('none', 'pay', 'miles')),
	CONSTRAINT "minimum_pay_terms_per_known" CHECK ("minimum_pay_terms"."per" in ('week', 'period')),
	CONSTRAINT "minimum_pay_terms_when_missed_known" CHECK ("minimum_pay_terms"."when_missed" in ('reduce', 'lose')),
	CONSTRAINT "minimum_pay_terms_whole" CHECK (("minimum_pay_terms"."basis" = 'pay') = ("minimum_pay_terms"."amount" is not null) and ("minimum_pay_terms"."basis" = 'miles') = ("minimum_pay_terms"."miles" is not null)
        and ("minimum_pay_terms"."rate_per_mile" is null or "minimum_pay_terms"."basis" = 'miles')),
	CONSTRAINT "minimum_pay_terms_amounts" CHECK ("minimum_pay_terms"."amount" > 0 and "minimum_pay_terms"."miles" > 0 and "minimum_pay_terms"."rate_per_mile" > 0),
	CONSTRAINT "minimum_pay_terms_days" CHECK ("minimum_pay_terms"."days_per_week" between 1 and 7)
);
--> statement-breakpoint
ALTER TABLE "settlement_line" DROP CONSTRAINT "settlement_line_kind_known";--> statement-breakpoint
ALTER TABLE "settlement" ADD COLUMN "minimum_pay_days_missed" numeric(4, 1);--> statement-breakpoint
ALTER TABLE "minimum_pay_terms" ADD CONSTRAINT "minimum_pay_terms_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "minimum_pay_terms" ADD CONSTRAINT "minimum_pay_terms_terminal_id_terminal_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminal"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "minimum_pay_terms" ADD CONSTRAINT "minimum_pay_terms_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "minimum_pay_terms" ADD CONSTRAINT "minimum_pay_terms_updated_by_principal_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "minimum_pay_terms_once" ON "minimum_pay_terms" USING btree (tenant_id,coalesce("terminal_id", "driver_id", '00000000-0000-0000-0000-000000000000'::uuid));--> statement-breakpoint
CREATE INDEX "minimum_pay_terms_terminal_idx" ON "minimum_pay_terms" USING btree ("terminal_id");--> statement-breakpoint
CREATE INDEX "minimum_pay_terms_driver_idx" ON "minimum_pay_terms" USING btree ("driver_id");--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_minimum_pay_days" CHECK ("settlement"."minimum_pay_days_missed" >= 0);--> statement-breakpoint
ALTER TABLE "settlement_line" ADD CONSTRAINT "settlement_line_kind_known" CHECK ("settlement_line"."kind" in ('trip_pay', 'reimbursement', 'expense_deduction', 'adjustment', 'deduction', 'carried_balance', 'per_diem', 'per_diem_excess', 'minimum_pay', 'minimum_pay_credit'));--> statement-breakpoint
ALTER TABLE "minimum_pay_terms" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "minimum_pay_terms" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "minimum_pay_terms" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
