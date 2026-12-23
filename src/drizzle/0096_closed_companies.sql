-- A company that closed: its people may only sign in and export its records
-- (docs/design/closed-companies.md). Nothing closes here.
--
-- The migrations run in one transaction, so the slow part, the two indexes,
-- comes first and the tenant table, which every request reads, is locked last.
-- The check on document_access is not run over the old rows: it only allows more
-- than the one it replaces.
SET LOCAL lock_timeout = '30s';--> statement-breakpoint
CREATE INDEX "events_tenant_idx" ON "events" USING btree (tenant_id,"id");--> statement-breakpoint
CREATE INDEX "position_tenant_idx" ON "position" USING btree (tenant_id,"id");--> statement-breakpoint
ALTER TABLE "document_access" DROP CONSTRAINT "document_access_via_known";--> statement-breakpoint
ALTER TABLE "document_access" ADD CONSTRAINT "document_access_via_known" CHECK ("document_access"."via" in ('bearer', 'link', 'permit_book', 'export')) NOT VALID;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "closed_from" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "closed_reason" text;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "records_kept_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_closed_reason" CHECK ("tenant"."closed_reason" in ('canceled', 'paused', 'unpaid'));--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_closed_together" CHECK (("tenant"."closed_from" is null) = ("tenant"."closed_reason" is null)
        and ("tenant"."closed_from" is not null or "tenant"."records_kept_until" is null));--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_records_kept_after_closing" CHECK ("tenant"."records_kept_until" > "tenant"."closed_from");--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_default_open" CHECK ("tenant"."closed_from" is null or "tenant"."slug" <> 'default');
