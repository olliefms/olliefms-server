-- Deleting a closed company for good (docs/design/closed-companies.md, DC1 to
-- DC10). Nothing is deleted here, and nothing deletes by itself.
--
-- The indexes come first: they are the slow part, and the tenant table, which
-- every request reads, is locked last.
SET LOCAL lock_timeout = '30s';--> statement-breakpoint
CREATE INDEX "bank_match_entry_idx" ON "bank_match" USING btree ("entry_id");--> statement-breakpoint
CREATE INDEX "check_call_stop_idx" ON "check_call" USING btree ("trip_stop_id");--> statement-breakpoint
CREATE INDEX "check_call_hours_idx" ON "check_call" USING btree ("hours_id");--> statement-breakpoint
CREATE INDEX "factoring_schedule_invoice_invoice_idx" ON "factoring_schedule_invoice" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "invoice_delivery_rendition_idx" ON "invoice_delivery" USING btree ("rendition_id");--> statement-breakpoint
CREATE INDEX "invoice_rendition_invoice_idx" ON "invoice_rendition" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "bill_document_idx" ON "bill" USING btree ("document_id") WHERE "bill"."document_id" is not null;--> statement-breakpoint
CREATE INDEX "payment_document_idx" ON "payment" USING btree ("document_id") WHERE "payment"."document_id" is not null;--> statement-breakpoint
CREATE INDEX "escrow_entry_settlement_idx" ON "escrow_entry" USING btree ("settlement_id");--> statement-breakpoint
CREATE INDEX "pay_adjustment_document_idx" ON "pay_adjustment" USING btree ("document_id") WHERE "pay_adjustment"."document_id" is not null;--> statement-breakpoint
ALTER TABLE "email_message" DROP CONSTRAINT "email_message_purpose_known";--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "delete_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "delete_reason" text;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "delete_noticed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "delete_warned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "delete_reminded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "deletion_finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_purpose_known" CHECK ("email_message"."purpose" in ('test', 'tracking.link', 'tracking.update', 'tracking.confirm', 'invoice', 'statement', 'factoring', 'certificate', 'company.deletion')) NOT VALID;--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_delete_reason" CHECK ("tenant"."delete_reason" in ('requested', 'year-over'));--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_delete_scheduled" CHECK (("tenant"."delete_after" is null) = ("tenant"."delete_reason" is null)
        and ("tenant"."delete_after" is null or "tenant"."closed_from" is not null)
        and ("tenant"."delete_after" is not null
          or ("tenant"."delete_noticed_at" is null and "tenant"."delete_warned_at" is null and "tenant"."delete_reminded_at" is null and "tenant"."deleted_at" is null))
        and ("tenant"."deleted_at" is null or ("tenant"."deleted_at" >= "tenant"."delete_after" and "tenant"."deleted_at" >= "tenant"."closed_from"))
        and ("tenant"."deleted_at" is not null or "tenant"."deletion_finished_at" is null));--> statement-breakpoint
-- The append-only tables let go of a row in one case: its company is being
-- deleted, which tenant_delete_scheduled allows only for a closed one whose time
-- has come.
CREATE FUNCTION ollie_tenant_deleted(t uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT exists (SELECT 1 FROM public."tenant" WHERE "id" = t AND "deleted_at" IS NOT NULL)
$$--> statement-breakpoint
CREATE OR REPLACE FUNCTION events_reject_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND ollie_tenant_deleted(OLD.tenant_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'events is append-only';
END $$ LANGUAGE plpgsql--> statement-breakpoint
CREATE OR REPLACE FUNCTION admin_audit_reject_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND ollie_tenant_deleted(OLD.tenant_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'admin_audit is append-only';
END $$ LANGUAGE plpgsql--> statement-breakpoint
CREATE OR REPLACE FUNCTION ledger_reject_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND ollie_tenant_deleted(OLD.tenant_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$ LANGUAGE plpgsql;
