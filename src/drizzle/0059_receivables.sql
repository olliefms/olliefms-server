CREATE TABLE "customer_statement" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"as_of" date NOT NULL,
	"pdf" "bytea" NOT NULL,
	"recipients" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invoice_adjustment" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"invoice_id" uuid NOT NULL,
	"payment_id" uuid,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"note" text,
	"amount" numeric(12, 2) NOT NULL,
	"adjusted_on" date NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reversed_at" timestamp with time zone,
	"reversed_by" uuid,
	"reverse_reason" text,
	CONSTRAINT "invoice_adjustment_amount_positive" CHECK ("invoice_adjustment"."amount" > 0),
	CONSTRAINT "invoice_adjustment_kind_known" CHECK ("invoice_adjustment"."kind" in ('short_pay', 'discount', 'write_off', 'bad_debt')),
	CONSTRAINT "invoice_adjustment_reason_known" CHECK ("invoice_adjustment"."reason" in ('rate_dispute', 'accessorial_denied', 'detention_denied', 'lumper_not_reimbursed', 'late_delivery', 'damage_claim', 'quick_pay_discount', 'missing_documents', 'other')),
	CONSTRAINT "invoice_adjustment_other_noted" CHECK ("invoice_adjustment"."reason" <> 'other' or "invoice_adjustment"."note" is not null),
	CONSTRAINT "invoice_adjustment_reverse_whole" CHECK (("invoice_adjustment"."reversed_at" is null) = ("invoice_adjustment"."reversed_by" is null))
);
--> statement-breakpoint
CREATE TABLE "invoice_collection_note" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"invoice_id" uuid NOT NULL,
	"note" text NOT NULL,
	"contact" text,
	"promised_on" date,
	"follow_up_on" date,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"method" text NOT NULL,
	"reference" text,
	"received_on" date NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"notes" text,
	"document_id" uuid,
	"shortcut" boolean DEFAULT false NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_amount_positive" CHECK ("payment"."amount" > 0),
	CONSTRAINT "payment_method_known" CHECK ("payment"."method" in ('check', 'ach', 'wire', 'card', 'cash', 'other')),
	CONSTRAINT "payment_void_whole" CHECK (("payment"."voided_at" is null) = ("payment"."voided_by" is null) and ("payment"."voided_at" is null) = ("payment"."void_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "payment_application" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"payment_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"applied_on" date NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reversed_at" timestamp with time zone,
	"reversed_by" uuid,
	"reverse_reason" text,
	CONSTRAINT "payment_application_amount_positive" CHECK ("payment_application"."amount" > 0),
	CONSTRAINT "payment_application_reverse_whole" CHECK (("payment_application"."reversed_at" is null) = ("payment_application"."reversed_by" is null))
);
--> statement-breakpoint
CREATE TABLE "payment_refund" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"payment_id" uuid NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"refunded_on" date NOT NULL,
	"reference" text,
	"note" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reversed_at" timestamp with time zone,
	"reversed_by" uuid,
	CONSTRAINT "payment_refund_amount_positive" CHECK ("payment_refund"."amount" > 0),
	CONSTRAINT "payment_refund_reverse_whole" CHECK (("payment_refund"."reversed_at" is null) = ("payment_refund"."reversed_by" is null))
);
--> statement-breakpoint
ALTER TABLE "email_message" DROP CONSTRAINT "email_message_purpose_known";--> statement-breakpoint
ALTER TABLE "customer_statement" ADD CONSTRAINT "customer_statement_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_statement" ADD CONSTRAINT "customer_statement_customer_id_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_statement" ADD CONSTRAINT "customer_statement_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_adjustment" ADD CONSTRAINT "invoice_adjustment_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_adjustment" ADD CONSTRAINT "invoice_adjustment_invoice_id_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_adjustment" ADD CONSTRAINT "invoice_adjustment_payment_id_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_adjustment" ADD CONSTRAINT "invoice_adjustment_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_adjustment" ADD CONSTRAINT "invoice_adjustment_reversed_by_principal_id_fk" FOREIGN KEY ("reversed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_collection_note" ADD CONSTRAINT "invoice_collection_note_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_collection_note" ADD CONSTRAINT "invoice_collection_note_invoice_id_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_collection_note" ADD CONSTRAINT "invoice_collection_note_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_customer_id_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_document_id_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."document"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_voided_by_principal_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_application" ADD CONSTRAINT "payment_application_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_application" ADD CONSTRAINT "payment_application_payment_id_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_application" ADD CONSTRAINT "payment_application_invoice_id_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_application" ADD CONSTRAINT "payment_application_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_application" ADD CONSTRAINT "payment_application_reversed_by_principal_id_fk" FOREIGN KEY ("reversed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_refund" ADD CONSTRAINT "payment_refund_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_refund" ADD CONSTRAINT "payment_refund_payment_id_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_refund" ADD CONSTRAINT "payment_refund_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_refund" ADD CONSTRAINT "payment_refund_reversed_by_principal_id_fk" FOREIGN KEY ("reversed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customer_statement_customer_idx" ON "customer_statement" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "invoice_adjustment_invoice_idx" ON "invoice_adjustment" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "invoice_adjustment_payment_idx" ON "invoice_adjustment" USING btree ("payment_id");--> statement-breakpoint
CREATE INDEX "invoice_collection_note_invoice_idx" ON "invoice_collection_note" USING btree ("invoice_id","created_at");--> statement-breakpoint
CREATE INDEX "payment_customer_idx" ON "payment" USING btree ("customer_id","received_on");--> statement-breakpoint
CREATE INDEX "payment_received_idx" ON "payment" USING btree ("received_on");--> statement-breakpoint
CREATE INDEX "payment_application_payment_idx" ON "payment_application" USING btree ("payment_id");--> statement-breakpoint
CREATE INDEX "payment_application_invoice_idx" ON "payment_application" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "payment_refund_payment_idx" ON "payment_refund" USING btree ("payment_id");--> statement-breakpoint
-- What is still owed (RC4): nothing on an invoice recorded as paid, the
-- total on any other. Each invoice recorded as paid becomes one payment
-- (method other, made by the old shortcut, so DELETE /v1/invoices/{id}/payment
-- still takes it off) applied in full, dated and attributed as recorded.
ALTER TABLE "invoice" ADD COLUMN "balance" numeric(12, 2);--> statement-breakpoint
UPDATE "invoice" SET "balance" = CASE WHEN "paid_on" IS NOT NULL THEN 0 ELSE "total" END;--> statement-breakpoint
ALTER TABLE "invoice" ALTER COLUMN "balance" SET NOT NULL;--> statement-breakpoint
WITH "paid" AS MATERIALIZED (
  SELECT i."tenant_id", i."id", i."customer_id", i."total", i."paid_on", i."paid_at", i."paid_by",
    (lpad(to_hex((extract(epoch from i."paid_at") * 1000)::bigint), 12, '0') || '7' || substr(md5(random()::text || clock_timestamp()::text), 1, 3) || to_hex(8 + floor(random() * 4)::int) || substr(md5(random()::text || clock_timestamp()::text), 1, 15))::uuid AS "payment_id",
    (lpad(to_hex((extract(epoch from i."paid_at") * 1000)::bigint), 12, '0') || '7' || substr(md5(random()::text || clock_timestamp()::text), 1, 3) || to_hex(8 + floor(random() * 4)::int) || substr(md5(random()::text || clock_timestamp()::text), 1, 15))::uuid AS "application_id"
  FROM "invoice" i WHERE i."paid_on" IS NOT NULL
), "made" AS (
  INSERT INTO "payment" ("tenant_id", "id", "customer_id", "method", "received_on", "amount", "notes", "shortcut", "created_by", "created_at", "updated_at")
  SELECT "tenant_id", "payment_id", "customer_id", 'other', "paid_on", "total",
    'Recorded as paid before payments were kept (migration 0059)', true, "paid_by", "paid_at", "paid_at"
  FROM "paid"
  RETURNING "id"
)
INSERT INTO "payment_application" ("tenant_id", "id", "payment_id", "invoice_id", "amount", "applied_on", "created_by", "created_at")
SELECT "tenant_id", "application_id", "payment_id", "id", "total", "paid_on", "paid_by", "paid_at" FROM "paid";--> statement-breakpoint
ALTER TABLE "invoice" DROP COLUMN "status";--> statement-breakpoint
ALTER TABLE "invoice" ADD COLUMN "status" text GENERATED ALWAYS AS (case when voided_at is not null then 'void' when balance <= 0 then 'paid' when balance < total then 'partial' else 'issued' end) STORED NOT NULL;--> statement-breakpoint
CREATE INDEX "invoice_status_idx" ON "invoice" USING btree ("status");--> statement-breakpoint
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_purpose_known" CHECK ("email_message"."purpose" in ('test', 'tracking.link', 'tracking.update', 'tracking.confirm', 'invoice', 'statement'));--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_balance_range" CHECK ("invoice"."balance" >= 0 and "invoice"."balance" <= "invoice"."total");--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_paid_when_settled" CHECK (("invoice"."paid_on" is null) = ("invoice"."balance" > 0));--> statement-breakpoint
ALTER TABLE "payment" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "payment" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payment" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "payment_application" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "payment_application" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payment_application" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "invoice_adjustment" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "invoice_adjustment" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "invoice_adjustment" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "payment_refund" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "payment_refund" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "payment_refund" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "invoice_collection_note" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "invoice_collection_note" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "invoice_collection_note" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "customer_statement" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "customer_statement" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_statement" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));
