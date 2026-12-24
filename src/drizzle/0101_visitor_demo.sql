-- Demos made for one visitor and deleted again (docs/design/demo-company.md).
-- No company that exists becomes one: their columns stay null, and the trigger
-- keeps them so.
SET LOCAL lock_timeout = '30s';--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "demo_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "demo_ready_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "demo_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "demo_given_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "demo_network" text;--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_visitor_demo" CHECK (("tenant"."demo_ends_at" is null or "tenant"."demo") and ("tenant"."demo_ready_at" is null or "tenant"."demo_ends_at" is not null)
        and ("tenant"."demo_used_at" is null or "tenant"."demo_ready_at" is not null)
        and ("tenant"."demo_given_at" is null) = ("tenant"."demo_used_at" is null)
        and ("tenant"."demo_network" is null or "tenant"."demo_given_at" is not null));--> statement-breakpoint
-- Said once, when it is made: it is what lets people in without a password and
-- lets the company be deleted by itself.
CREATE FUNCTION tenant_demo_ends_fixed() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'when a demo ends never changes, and no other tenant becomes one';
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "tenant_demo_ends_fixed" BEFORE UPDATE ON "tenant"
  FOR EACH ROW WHEN (OLD."demo_ends_at" IS DISTINCT FROM NEW."demo_ends_at") EXECUTE FUNCTION tenant_demo_ends_fixed();--> statement-breakpoint
-- Every other tenant's row stays for good, so that its slug is never given away.
CREATE FUNCTION tenant_row_kept() RETURNS trigger AS $$
BEGIN
  IF OLD."demo_ends_at" IS NULL OR OLD."deleted_at" IS NULL THEN
    RAISE EXCEPTION 'only a visitor''s demo that was deleted loses its tenant row';
  END IF;
  RETURN OLD;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "tenant_row_kept" BEFORE DELETE ON "tenant"
  FOR EACH ROW EXECUTE FUNCTION tenant_row_kept();
