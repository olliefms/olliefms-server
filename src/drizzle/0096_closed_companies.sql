-- A company that closed: its people may only sign in and export its records
-- (docs/design/closed-companies.md). Nothing closes here.
ALTER TABLE "document_access" DROP CONSTRAINT "document_access_via_known";--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "closed_from" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "closed_reason" text;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "records_kept_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_access" ADD CONSTRAINT "document_access_via_known" CHECK ("document_access"."via" in ('bearer', 'link', 'permit_book', 'export'));--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_closed_reason" CHECK ("tenant"."closed_reason" in ('canceled', 'paused', 'unpaid'));--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_closed_together" CHECK (("tenant"."closed_from" is null) = ("tenant"."closed_reason" is null)
        and ("tenant"."closed_from" is not null or "tenant"."records_kept_until" is null));--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_records_kept_after_closing" CHECK ("tenant"."records_kept_until" > "tenant"."closed_from");--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_default_open" CHECK ("tenant"."closed_from" is null or "tenant"."slug" <> 'default');