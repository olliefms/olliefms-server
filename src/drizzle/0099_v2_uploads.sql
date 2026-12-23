CREATE TABLE "v2_import_run" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"upload_digest" text NOT NULL,
	"options" jsonb NOT NULL,
	"trial_id" uuid,
	"failure" jsonb,
	"summary" jsonb,
	"report" jsonb,
	"created_by" uuid NOT NULL,
	"created_client_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "v2_import_run_kind_known" CHECK ("v2_import_run"."kind" in ('trial', 'import')),
	CONSTRAINT "v2_import_run_status_known" CHECK ("v2_import_run"."status" in ('queued', 'running', 'succeeded', 'failed')),
	CONSTRAINT "v2_import_run_ended" CHECK (("v2_import_run"."status" in ('succeeded', 'failed')) = ("v2_import_run"."finished_at" is not null) and ("v2_import_run"."status" = 'failed') = ("v2_import_run"."failure" is not null))
);
--> statement-breakpoint
CREATE TABLE "v2_upload" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"manifest" jsonb NOT NULL,
	"digest" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"used_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "v2_upload_part" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"sha256" text NOT NULL,
	"size" bigint NOT NULL,
	"media_type" text,
	"received_at" timestamp with time zone,
	"dropped_at" timestamp with time zone,
	CONSTRAINT "v2_upload_part_tenant_id_sha256_pk" PRIMARY KEY("tenant_id","sha256"),
	CONSTRAINT "v2_upload_part_sha256_form" CHECK ("v2_upload_part"."sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "v2_import_run" ADD CONSTRAINT "v2_import_run_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "v2_import_run" ADD CONSTRAINT "v2_import_run_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "v2_upload" ADD CONSTRAINT "v2_upload_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "v2_upload" ADD CONSTRAINT "v2_upload_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "v2_upload_part" ADD CONSTRAINT "v2_upload_part_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "v2_import_run_tenant_idx" ON "v2_import_run" USING btree ("tenant_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "v2_import_run_active" ON "v2_import_run" USING btree ("tenant_id") WHERE "v2_import_run"."status" in ('queued', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX "v2_upload_one" ON "v2_upload" USING btree ("tenant_id");--> statement-breakpoint
ALTER TABLE "v2_upload" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "v2_upload" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "v2_upload" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "v2_upload_part" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "v2_upload_part" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "v2_upload_part" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "v2_import_run" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "v2_import_run" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "v2_import_run" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
