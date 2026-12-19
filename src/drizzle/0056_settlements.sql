-- Driver settlements (ST5-ST16). Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "escrow_account" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"name" text NOT NULL,
	"target_amount" numeric(12, 2),
	"minimum_amount" numeric(12, 2),
	"closed_on" date,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "escrow_entry" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"occurred_on" date NOT NULL,
	"note" text,
	"settlement_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "escrow_entry_kind_known" CHECK ("escrow_entry"."kind" in ('deposit', 'withdrawal', 'interest', 'opening')),
	CONSTRAINT "escrow_entry_amount_nonzero" CHECK ("escrow_entry"."amount" <> 0)
);
--> statement-breakpoint
CREATE TABLE "pay_adjustment" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"occurred_on" date NOT NULL,
	"note" text NOT NULL,
	"reference" text,
	"settlement_id" uuid,
	"corrects_settlement_id" uuid,
	"escrow_account_id" uuid,
	"document_id" uuid,
	"documents_waived_reason" text,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pay_adjustment_kind_known" CHECK ("pay_adjustment"."kind" in ('bonus', 'other_earning', 'escrow_withdrawal', 'advance', 'chargeback', 'other_deduction')),
	CONSTRAINT "pay_adjustment_amount_positive" CHECK ("pay_adjustment"."amount" > 0),
	CONSTRAINT "pay_adjustment_escrow" CHECK (("pay_adjustment"."kind" = 'escrow_withdrawal') = ("pay_adjustment"."escrow_account_id" is not null)),
	CONSTRAINT "pay_adjustment_void_whole" CHECK (("pay_adjustment"."voided_at" is null) = ("pay_adjustment"."voided_by" is null) and ("pay_adjustment"."voided_at" is null) = ("pay_adjustment"."void_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "pay_deduction" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"description" text,
	"amount" numeric(12, 2) NOT NULL,
	"frequency" text NOT NULL,
	"total_amount" numeric(12, 2),
	"starting_paid" numeric(12, 2) DEFAULT '0' NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date,
	"lease_reference" text,
	"escrow_account_id" uuid,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pay_deduction_kind_known" CHECK ("pay_deduction"."kind" in ('insurance', 'eld', 'truck_lease', 'trailer_rent', 'plates_permits', 'loan', 'escrow_deposit', 'other')),
	CONSTRAINT "pay_deduction_frequency_known" CHECK ("pay_deduction"."frequency" in ('every_statement', 'monthly')),
	CONSTRAINT "pay_deduction_amount_positive" CHECK ("pay_deduction"."amount" > 0),
	CONSTRAINT "pay_deduction_total_positive" CHECK ("pay_deduction"."total_amount" is null or "pay_deduction"."total_amount" > 0),
	CONSTRAINT "pay_deduction_starting_paid" CHECK ("pay_deduction"."starting_paid" >= 0),
	CONSTRAINT "pay_deduction_dates" CHECK ("pay_deduction"."ends_on" is null or "pay_deduction"."ends_on" >= "pay_deduction"."starts_on"),
	CONSTRAINT "pay_deduction_escrow" CHECK (("pay_deduction"."kind" = 'escrow_deposit') = ("pay_deduction"."escrow_account_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "settlement" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"pay_date" date NOT NULL,
	"settlement_number" text,
	"driver_notes" text,
	"internal_notes" text,
	"approved_at" timestamp with time zone,
	"approved_by" uuid,
	"earnings" numeric(12, 2),
	"deductions" numeric(12, 2),
	"net_pay" numeric(12, 2),
	"carried_out" numeric(12, 2),
	"paid_on" date,
	"paid_method" text,
	"paid_reference" text,
	"paid_at" timestamp with time zone,
	"paid_by" uuid,
	"status" text GENERATED ALWAYS AS (case when paid_on is not null then 'paid' when approved_at is not null then 'approved' else 'draft' end) STORED NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settlement_period" CHECK ("settlement"."period_end" >= "settlement"."period_start"),
	CONSTRAINT "settlement_paid_method_known" CHECK ("settlement"."paid_method" is null or "settlement"."paid_method" in ('ach', 'check', 'cash', 'card', 'other')),
	CONSTRAINT "settlement_approval_whole" CHECK (("settlement"."approved_at" is null) = ("settlement"."approved_by" is null)
        and ("settlement"."approved_at" is null) = ("settlement"."net_pay" is null)
        and ("settlement"."approved_at" is null) = ("settlement"."earnings" is null)
        and ("settlement"."approved_at" is null) = ("settlement"."deductions" is null)
        and ("settlement"."approved_at" is null) = ("settlement"."carried_out" is null)
        and ("settlement"."approved_at" is null or "settlement"."settlement_number" is not null)),
	CONSTRAINT "settlement_paid_whole" CHECK (("settlement"."paid_on" is null) = ("settlement"."paid_at" is null) and ("settlement"."paid_on" is null) = ("settlement"."paid_by" is null)
        and ("settlement"."paid_on" is null) = ("settlement"."paid_method" is null)
        and ("settlement"."paid_on" is null or "settlement"."approved_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "settlement_hold" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"settlement_id" uuid NOT NULL,
	"item_key" text NOT NULL,
	CONSTRAINT "settlement_hold_settlement_id_item_key_pk" PRIMARY KEY("settlement_id","item_key")
);
--> statement-breakpoint
CREATE TABLE "settlement_line" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"settlement_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"kind" text NOT NULL,
	"driver_id" uuid NOT NULL,
	"occurred_on" date NOT NULL,
	"description" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"trip_id" uuid,
	"expense_id" uuid,
	"adjustment_id" uuid,
	"deduction_id" uuid,
	"carried_from_id" uuid,
	"detail" jsonb,
	CONSTRAINT "settlement_line_kind_known" CHECK ("settlement_line"."kind" in ('trip_pay', 'reimbursement', 'expense_deduction', 'adjustment', 'deduction', 'carried_balance'))
);
--> statement-breakpoint
CREATE TABLE "settlement_number_counter" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"year" integer NOT NULL,
	"last" integer NOT NULL,
	CONSTRAINT "settlement_number_counter_tenant_id_year_pk" PRIMARY KEY("tenant_id","year")
);
--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "settles_through_driver_id" uuid;--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "pay_frequency" text;--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "pay_period_anchor" date;--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "pay_day_offset_days" integer;--> statement-breakpoint
ALTER TABLE "escrow_account" ADD CONSTRAINT "escrow_account_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escrow_account" ADD CONSTRAINT "escrow_account_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escrow_account" ADD CONSTRAINT "escrow_account_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escrow_entry" ADD CONSTRAINT "escrow_entry_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escrow_entry" ADD CONSTRAINT "escrow_entry_account_id_escrow_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."escrow_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escrow_entry" ADD CONSTRAINT "escrow_entry_settlement_id_settlement_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."settlement"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escrow_entry" ADD CONSTRAINT "escrow_entry_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_adjustment" ADD CONSTRAINT "pay_adjustment_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_adjustment" ADD CONSTRAINT "pay_adjustment_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_adjustment" ADD CONSTRAINT "pay_adjustment_settlement_id_settlement_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."settlement"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_adjustment" ADD CONSTRAINT "pay_adjustment_corrects_settlement_id_settlement_id_fk" FOREIGN KEY ("corrects_settlement_id") REFERENCES "public"."settlement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_adjustment" ADD CONSTRAINT "pay_adjustment_escrow_account_id_escrow_account_id_fk" FOREIGN KEY ("escrow_account_id") REFERENCES "public"."escrow_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_adjustment" ADD CONSTRAINT "pay_adjustment_document_id_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."document"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_adjustment" ADD CONSTRAINT "pay_adjustment_voided_by_principal_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_adjustment" ADD CONSTRAINT "pay_adjustment_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_deduction" ADD CONSTRAINT "pay_deduction_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_deduction" ADD CONSTRAINT "pay_deduction_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_deduction" ADD CONSTRAINT "pay_deduction_escrow_account_id_escrow_account_id_fk" FOREIGN KEY ("escrow_account_id") REFERENCES "public"."escrow_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_deduction" ADD CONSTRAINT "pay_deduction_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_approved_by_principal_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_paid_by_principal_id_fk" FOREIGN KEY ("paid_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_hold" ADD CONSTRAINT "settlement_hold_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_hold" ADD CONSTRAINT "settlement_hold_settlement_id_settlement_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."settlement"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_line" ADD CONSTRAINT "settlement_line_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_line" ADD CONSTRAINT "settlement_line_settlement_id_settlement_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."settlement"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_line" ADD CONSTRAINT "settlement_line_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_line" ADD CONSTRAINT "settlement_line_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_line" ADD CONSTRAINT "settlement_line_expense_id_expense_id_fk" FOREIGN KEY ("expense_id") REFERENCES "public"."expense"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_line" ADD CONSTRAINT "settlement_line_adjustment_id_pay_adjustment_id_fk" FOREIGN KEY ("adjustment_id") REFERENCES "public"."pay_adjustment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_line" ADD CONSTRAINT "settlement_line_deduction_id_pay_deduction_id_fk" FOREIGN KEY ("deduction_id") REFERENCES "public"."pay_deduction"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_line" ADD CONSTRAINT "settlement_line_carried_from_id_settlement_id_fk" FOREIGN KEY ("carried_from_id") REFERENCES "public"."settlement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_number_counter" ADD CONSTRAINT "settlement_number_counter_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "escrow_account_driver_idx" ON "escrow_account" USING btree ("driver_id");--> statement-breakpoint
CREATE UNIQUE INDEX "escrow_account_name" ON "escrow_account" USING btree (tenant_id,"driver_id",lower("name"));--> statement-breakpoint
CREATE INDEX "escrow_entry_account_idx" ON "escrow_entry" USING btree ("account_id","occurred_on");--> statement-breakpoint
CREATE INDEX "pay_adjustment_driver_idx" ON "pay_adjustment" USING btree ("driver_id","occurred_on");--> statement-breakpoint
CREATE INDEX "pay_adjustment_settlement_idx" ON "pay_adjustment" USING btree ("settlement_id") WHERE "pay_adjustment"."settlement_id" is not null;--> statement-breakpoint
CREATE INDEX "pay_deduction_driver_idx" ON "pay_deduction" USING btree ("driver_id");--> statement-breakpoint
CREATE INDEX "settlement_driver_idx" ON "settlement" USING btree ("driver_id","period_end");--> statement-breakpoint
CREATE INDEX "settlement_status_idx" ON "settlement" USING btree ("status","id");--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_one_draft" ON "settlement" USING btree ("driver_id") WHERE "settlement"."approved_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_number_unique" ON "settlement" USING btree (tenant_id,lower("settlement_number")) WHERE "settlement"."settlement_number" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_line_position" ON "settlement_line" USING btree ("settlement_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_line_trip" ON "settlement_line" USING btree ("trip_id","driver_id") WHERE "settlement_line"."trip_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_line_expense" ON "settlement_line" USING btree ("expense_id") WHERE "settlement_line"."expense_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_line_adjustment" ON "settlement_line" USING btree ("adjustment_id") WHERE "settlement_line"."adjustment_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_line_carried" ON "settlement_line" USING btree ("carried_from_id") WHERE "settlement_line"."carried_from_id" is not null;--> statement-breakpoint
CREATE INDEX "settlement_line_deduction_idx" ON "settlement_line" USING btree ("deduction_id") WHERE "settlement_line"."deduction_id" is not null;--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_settles_through_driver_id_driver_id_fk" FOREIGN KEY ("settles_through_driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_settles_through_other" CHECK ("driver"."settles_through_driver_id" <> "driver"."id");--> statement-breakpoint
ALTER TABLE "terminal" ADD CONSTRAINT "terminal_pay_schedule" CHECK (("terminal"."pay_frequency" is null and "terminal"."pay_period_anchor" is null and "terminal"."pay_day_offset_days" is null)
        or ("terminal"."pay_frequency" in ('weekly', 'biweekly', 'semimonthly', 'monthly')
          and "terminal"."pay_day_offset_days" between 0 and 31
          and ("terminal"."pay_frequency" in ('semimonthly', 'monthly') or "terminal"."pay_period_anchor" is not null)));--> statement-breakpoint
ALTER TABLE "escrow_account" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "escrow_account" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "escrow_account" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "escrow_entry" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "escrow_entry" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "escrow_entry" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "pay_adjustment" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "pay_adjustment" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "pay_adjustment" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "pay_deduction" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "pay_deduction" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "pay_deduction" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "settlement" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "settlement" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "settlement" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "settlement_hold" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "settlement_hold" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "settlement_hold" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "settlement_line" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "settlement_line" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "settlement_line" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "settlement_number_counter" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "settlement_number_counter" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "settlement_number_counter" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
