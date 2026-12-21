CREATE TABLE "invoice_load" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"load_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "invoice_load_invoice_id_load_id_pk" PRIMARY KEY("invoice_id","load_id")
);
--> statement-breakpoint
ALTER TABLE "invoice" DROP CONSTRAINT "invoice_load_id_load_id_fk";
--> statement-breakpoint
DROP INDEX "invoice_load_live";--> statement-breakpoint
DROP INDEX "load_invoice_unique";--> statement-breakpoint
CREATE INDEX "load_invoice_idx" ON "load" USING btree ("invoice_id");--> statement-breakpoint
DROP INDEX "invoice_load_idx";--> statement-breakpoint
ALTER TABLE "invoice" ADD COLUMN "kind" text DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoice" ADD COLUMN "supplements_id" uuid;--> statement-breakpoint
ALTER TABLE "invoice_line" ADD COLUMN "load_id" uuid;--> statement-breakpoint
ALTER TABLE "invoice_line" ADD COLUMN "rate_item_id" uuid;--> statement-breakpoint
ALTER TABLE "invoice_load" ADD CONSTRAINT "invoice_load_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_load" ADD CONSTRAINT "invoice_load_invoice_id_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_load" ADD CONSTRAINT "invoice_load_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_load_position" ON "invoice_load" USING btree ("invoice_id","position");--> statement-breakpoint
CREATE INDEX "invoice_load_load_idx" ON "invoice_load" USING btree ("load_id");--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_supplements_id_invoice_id_fk" FOREIGN KEY ("supplements_id") REFERENCES "public"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_rate_item_id_load_rate_item_id_fk" FOREIGN KEY ("rate_item_id") REFERENCES "public"."load_rate_item"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoice_supplements_idx" ON "invoice" USING btree ("supplements_id");--> statement-breakpoint
CREATE INDEX "invoice_line_rate_item_idx" ON "invoice_line" USING btree ("rate_item_id");--> statement-breakpoint
CREATE INDEX "invoice_line_load_idx" ON "invoice_line" USING btree ("load_id");--> statement-breakpoint
-- Every invoice so far billed one load: link it, and say which load each
-- line bills. A live invoice's lines are its load's lines as they stand (an
-- invoiced load's lines cannot change), so they are matched by position.
INSERT INTO "invoice_load" ("tenant_id", "invoice_id", "load_id", "position")
  SELECT "tenant_id", "id", "load_id", 1 FROM "invoice";--> statement-breakpoint
UPDATE "invoice_line" l SET "load_id" = i."load_id" FROM "invoice" i WHERE i."id" = l."invoice_id";--> statement-breakpoint
UPDATE "invoice_line" l SET "rate_item_id" = r."id"
  FROM "invoice" i, "load" ld, "load_rate_item" r
  WHERE i."id" = l."invoice_id" AND ld."id" = i."load_id" AND ld."invoice_id" = i."id"
    AND r."load_id" = ld."id" AND r."position" = l."position"
    AND r."type" = l."type" AND r."amount" = l."amount";--> statement-breakpoint
-- An invoiced load's lines could not change, so every live line matched. If
-- one did not, stop here: a live line naming no revenue line would be billed
-- again and counted twice in percent pay.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM "invoice_line" l JOIN "invoice" i ON i."id" = l."invoice_id"
      JOIN "load" ld ON ld."invoice_id" = i."id"
    WHERE l."rate_item_id" IS NULL
  ) THEN
    RAISE EXCEPTION 'migration 0058: a live invoice line matches no revenue line of its load; see docs/operations/loads-and-customers.md';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "invoice_line" ALTER COLUMN "load_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "invoice" DROP COLUMN "load_id";--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_kind_known" CHECK ("invoice"."kind" in ('standard', 'summary', 'supplemental'));--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_supplements_kind" CHECK (("invoice"."kind" = 'supplemental') = ("invoice"."supplements_id" is not null));--> statement-breakpoint
ALTER TABLE "invoice_load" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "invoice_load" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "invoice_load" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));