CREATE TABLE "customer_factoring" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"customer_id" uuid PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"factor_id" uuid,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_factoring_mode_known" CHECK ("customer_factoring"."mode" in ('factored', 'no_buy', 'direct')),
	CONSTRAINT "customer_factoring_factor_when_factored" CHECK ("customer_factoring"."mode" = 'factored' or "customer_factoring"."factor_id" is null)
);
--> statement-breakpoint
CREATE TABLE "factor" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"remit_name" text,
	"remit_line1" text NOT NULL,
	"remit_line2" text,
	"remit_city" text NOT NULL,
	"remit_state" text NOT NULL,
	"remit_postal_code" text,
	"remit_country" text NOT NULL,
	"email" text,
	"phone" text,
	"portal_url" text,
	"module" text,
	"sends" text DEFAULT 'carrier_sends' NOT NULL,
	"advance_rate" numeric(5, 2) NOT NULL,
	"fee_percent" numeric(5, 2) NOT NULL,
	"reserve_percent" numeric(5, 2) NOT NULL,
	"recourse_days" integer,
	"is_default" boolean DEFAULT false NOT NULL,
	"notes" text,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factor_sends_known" CHECK ("factor"."sends" in ('factor_sends', 'carrier_sends')),
	CONSTRAINT "factor_terms_range" CHECK ("factor"."advance_rate" between 0 and 100 and "factor"."fee_percent" between 0 and 100 and "factor"."reserve_percent" between 0 and 100),
	CONSTRAINT "factor_recourse_range" CHECK ("factor"."recourse_days" is null or "factor"."recourse_days" between 1 and 365),
	CONSTRAINT "factor_default_active" CHECK (not "factor"."is_default" or "factor"."archived_at" is null)
);
--> statement-breakpoint
CREATE TABLE "factor_entry" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"factor_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"entry_on" date NOT NULL,
	"invoice_id" uuid,
	"schedule_id" uuid,
	"reverses_id" uuid,
	"external_ref" text,
	"note" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factor_entry_kind_known" CHECK ("factor_entry"."kind" in ('advance', 'fee', 'reserve_held', 'reserve_release', 'chargeback', 'chargeback_fee', 'repurchase', 'other_fee')),
	CONSTRAINT "factor_entry_amount_positive" CHECK ("factor_entry"."amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "factor_notice" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"customer_id" uuid NOT NULL,
	"factor_id" uuid NOT NULL,
	"sent_on" date,
	"acknowledged_on" date,
	"document_id" uuid,
	"released_on" date,
	"release_document_id" uuid,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factor_notice_customer_id_factor_id_pk" PRIMARY KEY("customer_id","factor_id"),
	CONSTRAINT "factor_notice_order" CHECK (("factor_notice"."acknowledged_on" is null or ("factor_notice"."sent_on" is not null and "factor_notice"."acknowledged_on" >= "factor_notice"."sent_on")))
);
--> statement-breakpoint
CREATE TABLE "factoring_schedule" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"factor_id" uuid NOT NULL,
	"schedule_number" integer NOT NULL,
	"submitted_at" timestamp with time zone,
	"submitted_by" uuid,
	"submit_method" text,
	"submit_queued_at" timestamp with time zone,
	"submit_queued_by" uuid,
	"submit_error" text,
	"submit_reference" text,
	"pdf" "bytea",
	"funded_on" date,
	"funded_at" timestamp with time zone,
	"funded_by" uuid,
	"deposit" numeric(12, 2),
	"notes" text,
	"status" text GENERATED ALWAYS AS (case when funded_at is not null then 'funded' when submitted_at is not null then 'submitted' when submit_queued_at is not null then 'submitting' else 'draft' end) STORED NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factoring_schedule_submitted_whole" CHECK (("factoring_schedule"."submitted_at" is null) = ("factoring_schedule"."submitted_by" is null) and ("factoring_schedule"."submitted_at" is null) = ("factoring_schedule"."submit_method" is null)),
	CONSTRAINT "factoring_schedule_queued_whole" CHECK (("factoring_schedule"."submit_queued_at" is null) = ("factoring_schedule"."submit_queued_by" is null)),
	CONSTRAINT "factoring_schedule_funded_whole" CHECK (("factoring_schedule"."funded_at" is null) = ("factoring_schedule"."funded_on" is null) and ("factoring_schedule"."funded_at" is null) = ("factoring_schedule"."funded_by" is null)
        and ("factoring_schedule"."funded_at" is null) = ("factoring_schedule"."deposit" is null) and ("factoring_schedule"."funded_at" is null or "factoring_schedule"."submitted_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "factoring_schedule_invoice" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"schedule_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"rejected_at" timestamp with time zone,
	"rejected_by" uuid,
	"reject_reason" text,
	CONSTRAINT "factoring_schedule_invoice_schedule_id_invoice_id_pk" PRIMARY KEY("schedule_id","invoice_id"),
	CONSTRAINT "factoring_schedule_invoice_reject_whole" CHECK (("factoring_schedule_invoice"."rejected_at" is null) = ("factoring_schedule_invoice"."rejected_by" is null) and ("factoring_schedule_invoice"."rejected_at" is null) = ("factoring_schedule_invoice"."reject_reason" is null)),
	CONSTRAINT "factoring_schedule_invoice_amount_positive" CHECK ("factoring_schedule_invoice"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "document" DROP CONSTRAINT "document_type_known";--> statement-breakpoint
ALTER TABLE "email_message" DROP CONSTRAINT "email_message_purpose_known";--> statement-breakpoint
ALTER TABLE "payment" DROP CONSTRAINT "payment_method_known";--> statement-breakpoint
ALTER TABLE "invoice" ADD COLUMN "factor_id" uuid;--> statement-breakpoint
ALTER TABLE "customer_factoring" ADD CONSTRAINT "customer_factoring_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_factoring" ADD CONSTRAINT "customer_factoring_customer_id_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_factoring" ADD CONSTRAINT "customer_factoring_factor_id_factor_id_fk" FOREIGN KEY ("factor_id") REFERENCES "public"."factor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_factoring" ADD CONSTRAINT "customer_factoring_updated_by_principal_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor" ADD CONSTRAINT "factor_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor" ADD CONSTRAINT "factor_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor_entry" ADD CONSTRAINT "factor_entry_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor_entry" ADD CONSTRAINT "factor_entry_factor_id_factor_id_fk" FOREIGN KEY ("factor_id") REFERENCES "public"."factor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor_entry" ADD CONSTRAINT "factor_entry_invoice_id_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor_entry" ADD CONSTRAINT "factor_entry_schedule_id_factoring_schedule_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."factoring_schedule"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor_entry" ADD CONSTRAINT "factor_entry_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor_notice" ADD CONSTRAINT "factor_notice_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor_notice" ADD CONSTRAINT "factor_notice_customer_id_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor_notice" ADD CONSTRAINT "factor_notice_factor_id_factor_id_fk" FOREIGN KEY ("factor_id") REFERENCES "public"."factor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor_notice" ADD CONSTRAINT "factor_notice_document_id_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."document"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor_notice" ADD CONSTRAINT "factor_notice_release_document_id_document_id_fk" FOREIGN KEY ("release_document_id") REFERENCES "public"."document"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factor_notice" ADD CONSTRAINT "factor_notice_updated_by_principal_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factoring_schedule" ADD CONSTRAINT "factoring_schedule_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factoring_schedule" ADD CONSTRAINT "factoring_schedule_factor_id_factor_id_fk" FOREIGN KEY ("factor_id") REFERENCES "public"."factor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factoring_schedule" ADD CONSTRAINT "factoring_schedule_submitted_by_principal_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factoring_schedule" ADD CONSTRAINT "factoring_schedule_submit_queued_by_principal_id_fk" FOREIGN KEY ("submit_queued_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factoring_schedule" ADD CONSTRAINT "factoring_schedule_funded_by_principal_id_fk" FOREIGN KEY ("funded_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factoring_schedule" ADD CONSTRAINT "factoring_schedule_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factoring_schedule_invoice" ADD CONSTRAINT "factoring_schedule_invoice_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factoring_schedule_invoice" ADD CONSTRAINT "factoring_schedule_invoice_schedule_id_factoring_schedule_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."factoring_schedule"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factoring_schedule_invoice" ADD CONSTRAINT "factoring_schedule_invoice_invoice_id_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factoring_schedule_invoice" ADD CONSTRAINT "factoring_schedule_invoice_rejected_by_principal_id_fk" FOREIGN KEY ("rejected_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "factor_name_active" ON "factor" USING btree (tenant_id,lower("name")) WHERE "factor"."archived_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "factor_one_default" ON "factor" USING btree (tenant_id) WHERE "factor"."is_default";--> statement-breakpoint
CREATE INDEX "factor_entry_factor_idx" ON "factor_entry" USING btree ("factor_id","entry_on");--> statement-breakpoint
CREATE INDEX "factor_entry_invoice_idx" ON "factor_entry" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "factor_entry_reversed_once" ON "factor_entry" USING btree (tenant_id,"reverses_id");--> statement-breakpoint
CREATE UNIQUE INDEX "factor_entry_external_ref" ON "factor_entry" USING btree (tenant_id,"factor_id","external_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "factoring_schedule_number" ON "factoring_schedule" USING btree (tenant_id,"factor_id","schedule_number");--> statement-breakpoint
CREATE INDEX "factoring_schedule_factor_idx" ON "factoring_schedule" USING btree ("factor_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "factoring_schedule_invoice_live" ON "factoring_schedule_invoice" USING btree (tenant_id,"invoice_id") WHERE "factoring_schedule_invoice"."rejected_at" is null;--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_factor_id_factor_id_fk" FOREIGN KEY ("factor_id") REFERENCES "public"."factor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_type_known" CHECK ("document"."type" in ('rate_confirmation', 'bol', 'pod', 'lumper_receipt', 'scale_ticket', 'fuel_receipt', 'toll_receipt', 'parking_receipt', 'receipt', 'accessorial', 'invoice_backup', 'permit', 'registration', 'insurance', 'inspection', 'ifta', 'license', 'medical_card', 'manual', 'policy', 'notice_of_assignment', 'letter_of_release', 'photo', 'other'));--> statement-breakpoint
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_purpose_known" CHECK ("email_message"."purpose" in ('test', 'tracking.link', 'tracking.update', 'tracking.confirm', 'invoice', 'statement', 'factoring'));--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_method_known" CHECK ("payment"."method" in ('check', 'ach', 'wire', 'card', 'cash', 'other', 'paid_to_factor'));--> statement-breakpoint
ALTER TABLE "factor" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "factor" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "factor" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "customer_factoring" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "customer_factoring" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_factoring" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "factor_notice" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "factor_notice" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "factor_notice" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "factoring_schedule" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "factoring_schedule" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "factoring_schedule" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "factoring_schedule_invoice" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "factoring_schedule_invoice" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "factoring_schedule_invoice" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "factor_entry" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "factor_entry" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "factor_entry" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));