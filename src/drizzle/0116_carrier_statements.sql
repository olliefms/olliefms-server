CREATE TABLE "carrier_statement" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"statement_number" text,
	"account_ref" text,
	"truck_id" uuid,
	"period_end" date NOT NULL,
	"opening_balance" numeric(12, 2) DEFAULT '0' NOT NULL,
	"net_pay" numeric(12, 2) NOT NULL,
	"closing_balance" numeric(12, 2) DEFAULT '0' NOT NULL,
	"paid_on" date,
	"payment_reference" text,
	"escrow_balance" numeric(12, 2),
	"ytd_earnings" numeric(12, 2),
	"notes" text,
	"document_id" uuid,
	"history_only" boolean DEFAULT false NOT NULL,
	"opening_adjustment" numeric(12, 2) DEFAULT '0' NOT NULL,
	"recorded_at" timestamp with time zone,
	"recorded_by" uuid,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"status" text GENERATED ALWAYS AS (case when voided_at is not null then 'void' when recorded_at is not null then 'recorded' else 'draft' end) STORED NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "carrier_statement_net_pay" CHECK ("carrier_statement"."net_pay" >= 0),
	CONSTRAINT "carrier_statement_recorded_whole" CHECK (("carrier_statement"."recorded_at" is null) = ("carrier_statement"."recorded_by" is null)),
	CONSTRAINT "carrier_statement_void_recorded" CHECK ("carrier_statement"."voided_at" is null or "carrier_statement"."recorded_at" is not null),
	CONSTRAINT "carrier_statement_void_whole" CHECK (("carrier_statement"."voided_at" is null) = ("carrier_statement"."voided_by" is null) and ("carrier_statement"."voided_at" is null) = ("carrier_statement"."void_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "carrier_statement_expense" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"statement_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"expense_id" uuid,
	"made" boolean DEFAULT false NOT NULL,
	"live" boolean DEFAULT false NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"expense_on" date NOT NULL,
	CONSTRAINT "carrier_statement_expense_amount" CHECK ("carrier_statement_expense"."amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "carrier_statement_line" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"statement_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"kind" text NOT NULL,
	"category" text,
	"category_source" text,
	"description" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"occurred_on" date,
	"freight_bill" text,
	"load_id" uuid,
	"truck_id" uuid,
	"gross" numeric(12, 2),
	"percent" numeric(6, 3),
	"original_balance" numeric(12, 2),
	"remaining_balance" numeric(12, 2),
	CONSTRAINT "carrier_statement_line_amount" CHECK ("carrier_statement_line"."amount" <> 0),
	CONSTRAINT "carrier_statement_line_kind" CHECK ("carrier_statement_line"."kind" in ('earning', 'deduction')),
	CONSTRAINT "carrier_statement_line_category" CHECK ("carrier_statement_line"."category" is null
        or ("carrier_statement_line"."kind" = 'earning' and "carrier_statement_line"."category" in ('linehaul', 'fuel_surcharge', 'detention', 'layover', 'lumper', 'stop_off', 'tonu', 'accessorial', 'other'))
        or ("carrier_statement_line"."kind" = 'deduction' and "carrier_statement_line"."category" in ('fuel', 'toll', 'scale', 'lumper', 'parking', 'repair', 'parts', 'supplies', 'permit', 'insurance', 'wash', 'fuel_tax', 'other', 'escrow', 'advance', 'loan'))),
	CONSTRAINT "carrier_statement_line_source" CHECK (("carrier_statement_line"."category" is null) = ("carrier_statement_line"."category_source" is null))
);
--> statement-breakpoint
CREATE TABLE "carrier_statement_load" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"statement_id" uuid NOT NULL,
	"load_id" uuid NOT NULL,
	"treatment" text NOT NULL,
	"reason" text,
	"note" text,
	"applied" numeric(12, 2) DEFAULT '0' NOT NULL,
	"on_account" numeric(12, 2) DEFAULT '0' NOT NULL,
	"short_paid" numeric(12, 2) DEFAULT '0' NOT NULL,
	"extra" numeric(12, 2) DEFAULT '0' NOT NULL,
	"counted" numeric(12, 2) DEFAULT '0' NOT NULL,
	CONSTRAINT "carrier_statement_load_statement_id_load_id_pk" PRIMARY KEY("statement_id","load_id"),
	CONSTRAINT "carrier_statement_load_treatment" CHECK ("carrier_statement_load"."treatment" in ('apply', 'settle', 'extra', 'counted'))
);
--> statement-breakpoint
ALTER TABLE "payment" ADD COLUMN "carrier_statement_id" uuid;--> statement-breakpoint
ALTER TABLE "carrier_statement" ADD CONSTRAINT "carrier_statement_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement" ADD CONSTRAINT "carrier_statement_customer_id_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement" ADD CONSTRAINT "carrier_statement_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement" ADD CONSTRAINT "carrier_statement_document_id_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."document"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement" ADD CONSTRAINT "carrier_statement_recorded_by_principal_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement" ADD CONSTRAINT "carrier_statement_voided_by_principal_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement" ADD CONSTRAINT "carrier_statement_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement_expense" ADD CONSTRAINT "carrier_statement_expense_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement_expense" ADD CONSTRAINT "carrier_statement_expense_statement_id_carrier_statement_id_fk" FOREIGN KEY ("statement_id") REFERENCES "public"."carrier_statement"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement_expense" ADD CONSTRAINT "carrier_statement_expense_line_id_carrier_statement_line_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."carrier_statement_line"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement_expense" ADD CONSTRAINT "carrier_statement_expense_expense_id_expense_id_fk" FOREIGN KEY ("expense_id") REFERENCES "public"."expense"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement_line" ADD CONSTRAINT "carrier_statement_line_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement_line" ADD CONSTRAINT "carrier_statement_line_statement_id_carrier_statement_id_fk" FOREIGN KEY ("statement_id") REFERENCES "public"."carrier_statement"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement_line" ADD CONSTRAINT "carrier_statement_line_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement_line" ADD CONSTRAINT "carrier_statement_line_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement_load" ADD CONSTRAINT "carrier_statement_load_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement_load" ADD CONSTRAINT "carrier_statement_load_statement_id_carrier_statement_id_fk" FOREIGN KEY ("statement_id") REFERENCES "public"."carrier_statement"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_statement_load" ADD CONSTRAINT "carrier_statement_load_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "carrier_statement_once" ON "carrier_statement" USING btree ("customer_id","period_end",lower(coalesce("account_ref", '')),lower(coalesce("statement_number", ''))) WHERE "carrier_statement"."voided_at" is null;--> statement-breakpoint
CREATE INDEX "carrier_statement_period_idx" ON "carrier_statement" USING btree (tenant_id,"period_end");--> statement-breakpoint
CREATE INDEX "carrier_statement_document_idx" ON "carrier_statement" USING btree ("document_id") WHERE "carrier_statement"."document_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "carrier_statement_expense_live" ON "carrier_statement_expense" USING btree ("expense_id") WHERE "carrier_statement_expense"."live";--> statement-breakpoint
CREATE INDEX "carrier_statement_expense_expense_idx" ON "carrier_statement_expense" USING btree ("expense_id");--> statement-breakpoint
CREATE INDEX "carrier_statement_expense_statement_idx" ON "carrier_statement_expense" USING btree ("statement_id");--> statement-breakpoint
CREATE INDEX "carrier_statement_expense_line_idx" ON "carrier_statement_expense" USING btree ("line_id");--> statement-breakpoint
CREATE UNIQUE INDEX "carrier_statement_line_position" ON "carrier_statement_line" USING btree ("statement_id","position");--> statement-breakpoint
CREATE INDEX "carrier_statement_line_load_idx" ON "carrier_statement_line" USING btree ("load_id") WHERE "carrier_statement_line"."load_id" is not null;--> statement-breakpoint
CREATE INDEX "carrier_statement_load_load_idx" ON "carrier_statement_load" USING btree ("load_id");--> statement-breakpoint
CREATE INDEX "payment_carrier_statement_idx" ON "payment" USING btree ("carrier_statement_id") WHERE "payment"."carrier_statement_id" is not null;--> statement-breakpoint
ALTER TABLE "carrier_statement" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "carrier_statement" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "carrier_statement" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "carrier_statement_line" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "carrier_statement_line" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "carrier_statement_line" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "carrier_statement_load" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "carrier_statement_load" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "carrier_statement_load" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "carrier_statement_expense" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "carrier_statement_expense" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "carrier_statement_expense" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
-- The ledger follows a recorded statement like every other money record
-- (ledger_mark_dirty, migration 0068). Its lines never change once recorded.
CREATE TRIGGER carrier_statement_ledger_dirty AFTER UPDATE OF recorded_at, voided_at, paid_on, opening_adjustment ON carrier_statement FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('carrier_statement', 'id')--> statement-breakpoint
-- Books opened before this migration get the accounts it posts to and their rules.
INSERT INTO ledger_account (tenant_id, id, number, name, type, control, description)
SELECT b.tenant_id, gen_random_uuid(),
  CASE WHEN EXISTS (SELECT 1 FROM ledger_account a WHERE a.tenant_id = b.tenant_id AND lower(a.number) = v.number)
    THEN v.number || '-' || left(gen_random_uuid()::text, 6) ELSE v.number END,
  v.name, v.type, v.control, v.description
FROM accounting_book b CROSS JOIN (VALUES
  ('1240', 'Carrier statements', 'asset', 'carrier_clearing', 'What carriers you are leased to owe you by their statements, until they pay'),
  ('1250', 'Escrow held by carriers', 'asset', NULL, 'Money a carrier you are leased to holds for you'),
  ('2510', 'Loans from carriers', 'liability', NULL, 'Loans a carrier you are leased to takes payments for')
) AS v(number, name, type, control, description)--> statement-breakpoint
INSERT INTO posting_rule (tenant_id, key, effective_from, account_id)
SELECT DISTINCT ON (a.tenant_id, r.key) a.tenant_id, r.key, DATE '0001-01-01', a.id
FROM ledger_account a JOIN (VALUES
  ('carrier_clearing', '1240', 'Carrier statements'),
  ('carrier_escrow', '1250', 'Escrow held by carriers'),
  ('carrier_loan', '2510', 'Loans from carriers')
) AS r(key, number, name) ON a.name = r.name AND a.number LIKE r.number || '%'
ORDER BY a.tenant_id, r.key, a.created_at DESC
