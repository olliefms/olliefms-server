CREATE TABLE "v2_import_record" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"v2_table" text,
	"v2_id" text,
	"source" jsonb,
	"v3_table" text,
	"v3_id" uuid,
	"fingerprint" text
);
--> statement-breakpoint
ALTER TABLE "v2_import_record" ADD CONSTRAINT "v2_import_record_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "v2_import_record_v2_idx" ON "v2_import_record" USING btree ("v2_id");--> statement-breakpoint
CREATE UNIQUE INDEX "v2_import_record_v3_unique" ON "v2_import_record" USING btree ("tenant_id","v3_table","v3_id");--> statement-breakpoint
ALTER TABLE "v2_import_record" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "v2_import_record" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "v2_import_record" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
