CREATE TABLE "bill" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"vendor_id" uuid NOT NULL,
	"bill_number" text NOT NULL,
	"billed_on" date NOT NULL,
	"due_on" date NOT NULL,
	"total" numeric(12, 2) NOT NULL,
	"memo" text,
	"document_id" uuid,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bill_total_positive" CHECK ("bill"."total" > 0),
	CONSTRAINT "bill_due_after" CHECK ("bill"."due_on" >= "bill"."billed_on"),
	CONSTRAINT "bill_void_whole" CHECK (("bill"."voided_at" is null) = ("bill"."voided_by" is null) and ("bill"."voided_at" is null) = ("bill"."void_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "bill_line" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"bill_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"account_id" uuid,
	"expense_id" uuid,
	"expense_on" date,
	"amount" numeric(12, 2) NOT NULL,
	"description" text,
	"truck_id" uuid,
	"trailer_id" uuid,
	"trip_id" uuid,
	"load_id" uuid,
	"live" boolean DEFAULT true NOT NULL,
	CONSTRAINT "bill_line_amount_nonzero" CHECK ("bill_line"."amount" <> 0),
	CONSTRAINT "bill_line_one_kind" CHECK (("bill_line"."account_id" is null) = ("bill_line"."expense_on" is not null))
);
--> statement-breakpoint
CREATE TABLE "bill_payment" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"vendor_id" uuid NOT NULL,
	"paid_on" date NOT NULL,
	"method" text NOT NULL,
	"account_id" uuid,
	"reference" text,
	"amount" numeric(12, 2) NOT NULL,
	"notes" text,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bill_payment_method_known" CHECK ("bill_payment"."method" in ('check', 'ach', 'wire', 'card', 'cash', 'other', 'vendor_credit')),
	CONSTRAINT "bill_payment_amount_positive" CHECK ("bill_payment"."amount" > 0),
	CONSTRAINT "bill_payment_credit_account" CHECK ("bill_payment"."method" <> 'vendor_credit' or "bill_payment"."account_id" is not null),
	CONSTRAINT "bill_payment_void_whole" CHECK (("bill_payment"."voided_at" is null) = ("bill_payment"."voided_by" is null) and ("bill_payment"."voided_at" is null) = ("bill_payment"."void_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "bill_payment_application" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"payment_id" uuid NOT NULL,
	"bill_id" uuid NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"shares" bigint[] NOT NULL,
	CONSTRAINT "bill_payment_application_positive" CHECK ("bill_payment_application"."amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "vendor" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"account_number" text,
	"email" text,
	"phone" text,
	"remit_to" text,
	"terms_days" integer DEFAULT 30 NOT NULL,
	"default_account_id" uuid,
	"form_1099" text,
	"w9_received_on" date,
	"notes" text,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vendor_terms" CHECK ("vendor"."terms_days" between 0 and 365),
	CONSTRAINT "vendor_form_1099_known" CHECK ("vendor"."form_1099" is null or "vendor"."form_1099" in ('nonemployee_compensation', 'rents', 'other_income'))
);
--> statement-breakpoint
ALTER TABLE "ledger_line" ADD COLUMN "vendor_id" uuid;--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_vendor_id_vendor_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_document_id_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."document"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_voided_by_principal_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_line" ADD CONSTRAINT "bill_line_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_line" ADD CONSTRAINT "bill_line_bill_id_bill_id_fk" FOREIGN KEY ("bill_id") REFERENCES "public"."bill"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_line" ADD CONSTRAINT "bill_line_account_id_ledger_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."ledger_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_line" ADD CONSTRAINT "bill_line_expense_id_expense_id_fk" FOREIGN KEY ("expense_id") REFERENCES "public"."expense"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_payment" ADD CONSTRAINT "bill_payment_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_payment" ADD CONSTRAINT "bill_payment_vendor_id_vendor_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_payment" ADD CONSTRAINT "bill_payment_account_id_ledger_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."ledger_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_payment" ADD CONSTRAINT "bill_payment_voided_by_principal_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_payment" ADD CONSTRAINT "bill_payment_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_payment_application" ADD CONSTRAINT "bill_payment_application_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_payment_application" ADD CONSTRAINT "bill_payment_application_payment_id_bill_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."bill_payment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_payment_application" ADD CONSTRAINT "bill_payment_application_bill_id_bill_id_fk" FOREIGN KEY ("bill_id") REFERENCES "public"."bill"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor" ADD CONSTRAINT "vendor_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor" ADD CONSTRAINT "vendor_default_account_id_ledger_account_id_fk" FOREIGN KEY ("default_account_id") REFERENCES "public"."ledger_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor" ADD CONSTRAINT "vendor_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bill_number_live" ON "bill" USING btree ("vendor_id",lower("bill_number")) WHERE "bill"."voided_at" is null;--> statement-breakpoint
CREATE INDEX "bill_due_idx" ON "bill" USING btree ("tenant_id","due_on");--> statement-breakpoint
CREATE UNIQUE INDEX "bill_line_position" ON "bill_line" USING btree ("bill_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "bill_line_expense_live" ON "bill_line" USING btree ("expense_id") WHERE "bill_line"."live" and "bill_line"."expense_id" is not null;--> statement-breakpoint
CREATE INDEX "bill_payment_vendor_idx" ON "bill_payment" USING btree ("vendor_id","paid_on");--> statement-breakpoint
CREATE UNIQUE INDEX "bill_payment_application_once" ON "bill_payment_application" USING btree ("payment_id","bill_id");--> statement-breakpoint
CREATE INDEX "bill_payment_application_bill_idx" ON "bill_payment_application" USING btree ("bill_id");--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_name_live" ON "vendor" USING btree (tenant_id,lower("name")) WHERE "vendor"."archived_at" is null;--> statement-breakpoint
ALTER TABLE "vendor" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "vendor" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "vendor" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "bill" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "bill" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bill" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "bill_line" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "bill_line" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bill_line" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "bill_payment" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "bill_payment" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bill_payment" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "bill_payment_application" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "bill_payment_application" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bill_payment_application" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
-- The ledger follows them like every other money record (ledger_mark_dirty,
-- migration 0068). A bill's lines are replaced whole, so its own row changes too
-- unless the total stays the same.
CREATE TRIGGER bill_ledger_dirty AFTER INSERT OR UPDATE OF billed_on, total, voided_at ON bill FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('bill', 'id')--> statement-breakpoint
CREATE TRIGGER bill_line_ledger_dirty AFTER INSERT OR DELETE ON bill_line FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('bill', 'bill_id')--> statement-breakpoint
CREATE TRIGGER bill_payment_ledger_dirty AFTER INSERT OR UPDATE OF voided_at ON bill_payment FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('bill_payment', 'id')--> statement-breakpoint
CREATE TRIGGER bill_payment_application_ledger_dirty AFTER INSERT ON bill_payment_application FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('bill_payment', 'payment_id')--> statement-breakpoint
-- Books opened before this migration get the payables account and its rule.
INSERT INTO ledger_account (tenant_id, id, number, name, type, control, description)
SELECT b.tenant_id, gen_random_uuid(),
  CASE WHEN EXISTS (SELECT 1 FROM ledger_account a WHERE a.tenant_id = b.tenant_id AND lower(a.number) = '2000')
    THEN '2000-' || left(gen_random_uuid()::text, 6) ELSE '2000' END,
  'Accounts payable', 'liability', 'ap', 'Vendor bills not paid yet'
FROM accounting_book b--> statement-breakpoint
INSERT INTO posting_rule (tenant_id, key, effective_from, account_id)
SELECT tenant_id, 'ap', '0001-01-01', id FROM ledger_account WHERE control = 'ap'
