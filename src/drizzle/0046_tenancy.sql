-- Tenancy (ADR 0002 phase 2, docs/operations/tenancy.md). Every table but
-- `tenant` and `settings` gets tenant_id and a row-level security policy that
-- shows a connection only its tenant's rows. Every existing row belongs to the
-- default tenant. Run as system work (src/db/migrate.ts).

CREATE FUNCTION ollie_current_tenant() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid
$$--> statement-breakpoint
CREATE FUNCTION ollie_tenant_visible(t uuid) RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT t = ollie_current_tenant() OR coalesce(current_setting('app.tenant_scope', true), '') = 'all'
$$--> statement-breakpoint
CREATE TABLE "tenant" (
	"id" uuid PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"base_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_slug_format" CHECK ("tenant"."slug" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
	CONSTRAINT "tenant_status" CHECK ("tenant"."status" in ('active', 'suspended'))
)--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_slug_unique" ON "tenant" USING btree ("slug")--> statement-breakpoint
INSERT INTO "tenant" ("id", "slug", "name") VALUES ('00000000-0000-0000-0000-000000000001', 'default', 'Default')--> statement-breakpoint
ALTER TABLE "account" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "account" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "account_link" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "account_link" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "admin_audit" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "admin_audit" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "auth_failure" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "auth_failure" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "auth_known_network" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "auth_known_network" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "blob" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "blob" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "check_call" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "check_call" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "customer" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "device" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "device" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "device_credential" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "device_credential" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "document" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "document" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "document_access" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "document_access" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "document_audience" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "document_audience" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "document_link" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "document_link" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "document_page" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "document_page" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "driver" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "events" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "expense" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "facility" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "facility" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "idempotency_keys" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "invoice" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "invoice" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "invoice_line" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "invoice_line" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "invoice_number_counter" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "invoice_number_counter" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "job" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "job" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "jwks" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "jwks" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "load" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "load" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "load_booked_rate_item" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "load_booked_rate_item" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "load_number_counter" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "load_number_counter" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "load_rate_item" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "load_rate_item" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "load_stop" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "load_stop" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "module_connect_state" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "module_connect_state" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "module_state" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "module_state" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "notification" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "notification_audience" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "notification_audience" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "notification_setting" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "notification_setting" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "oauth_access_token" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "oauth_client" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "oauth_client" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "oauth_client_assertion" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "oauth_client_assertion" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "oauth_client_resource" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "oauth_client_resource" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "oauth_consent" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "oauth_consent" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "oauth_resource" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "oauth_resource" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "passkey" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "passkey" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "position" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "position" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "principal" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "principal" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "push_subscription" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "push_subscription" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "session" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "terminal" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "trailer" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "trailer" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "trailer_hitch" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "trailer_hitch" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "trip" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "trip" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "trip_number_counter" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "trip_number_counter" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "trip_stop" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "trip_stop" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "trip_trailer" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "trip_trailer" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "truck" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "truck" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "truck_seat" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "truck_seat" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "verification" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "verification" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "webhook" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "webhook" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
ALTER TABLE "webhook_delivery" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000001' NOT NULL REFERENCES "tenant"("id")--> statement-breakpoint
ALTER TABLE "webhook_delivery" ALTER COLUMN "tenant_id" SET DEFAULT ollie_current_tenant()--> statement-breakpoint
UPDATE "job" SET "tenant_id" = NULL WHERE "kind" IN ('positions.prune', 'documents.access-prune', 'compliance.scan', 'notifications.prune')--> statement-breakpoint
ALTER TABLE "document_page" DROP CONSTRAINT "document_page_sha256_blob_sha256_fk"--> statement-breakpoint
ALTER TABLE "module_connect_state" DROP CONSTRAINT "module_connect_state_module_module_state_name_fk"--> statement-breakpoint
ALTER TABLE "auth_failure" DROP CONSTRAINT "auth_failure_pkey"--> statement-breakpoint
ALTER TABLE "auth_failure" ADD CONSTRAINT "auth_failure_tenant_id_key_pk" PRIMARY KEY("tenant_id","key")--> statement-breakpoint
ALTER TABLE "auth_known_network" DROP CONSTRAINT "auth_known_network_pkey"--> statement-breakpoint
ALTER TABLE "auth_known_network" ADD CONSTRAINT "auth_known_network_tenant_id_key_pk" PRIMARY KEY("tenant_id","key")--> statement-breakpoint
ALTER TABLE "blob" DROP CONSTRAINT "blob_pkey"--> statement-breakpoint
ALTER TABLE "blob" ADD CONSTRAINT "blob_tenant_id_sha256_pk" PRIMARY KEY("tenant_id","sha256")--> statement-breakpoint
ALTER TABLE "invoice_number_counter" DROP CONSTRAINT "invoice_number_counter_pkey"--> statement-breakpoint
ALTER TABLE "invoice_number_counter" ADD CONSTRAINT "invoice_number_counter_tenant_id_year_pk" PRIMARY KEY("tenant_id","year")--> statement-breakpoint
ALTER TABLE "load_number_counter" DROP CONSTRAINT "load_number_counter_pkey"--> statement-breakpoint
ALTER TABLE "load_number_counter" ADD CONSTRAINT "load_number_counter_tenant_id_year_pk" PRIMARY KEY("tenant_id","year")--> statement-breakpoint
ALTER TABLE "trip_number_counter" DROP CONSTRAINT "trip_number_counter_pkey"--> statement-breakpoint
ALTER TABLE "trip_number_counter" ADD CONSTRAINT "trip_number_counter_tenant_id_year_pk" PRIMARY KEY("tenant_id","year")--> statement-breakpoint
ALTER TABLE "module_state" DROP CONSTRAINT "module_state_pkey"--> statement-breakpoint
ALTER TABLE "module_state" ADD CONSTRAINT "module_state_tenant_id_name_pk" PRIMARY KEY("tenant_id","name")--> statement-breakpoint
ALTER TABLE "document_page" ADD CONSTRAINT "document_page_tenant_id_sha256_blob_tenant_id_sha256_fk" FOREIGN KEY ("tenant_id","sha256") REFERENCES "public"."blob"("tenant_id","sha256") ON DELETE no action ON UPDATE no action--> statement-breakpoint
ALTER TABLE "module_connect_state" ADD CONSTRAINT "module_connect_state_tenant_id_module_module_state_tenant_id_name_fk" FOREIGN KEY ("tenant_id","module") REFERENCES "public"."module_state"("tenant_id","name") ON DELETE no action ON UPDATE no action--> statement-breakpoint
ALTER TABLE "user" DROP CONSTRAINT "user_email_unique"--> statement-breakpoint
ALTER TABLE "user" DROP CONSTRAINT "user_username_unique"--> statement-breakpoint
ALTER TABLE "principal" DROP CONSTRAINT "principal_issuer_subject_unique"--> statement-breakpoint
DROP INDEX "trailer_unit_number_active"--> statement-breakpoint
DROP INDEX "truck_unit_number_active"--> statement-breakpoint
DROP INDEX "customer_name_active"--> statement-breakpoint
DROP INDEX "expense_external_ref_unique"--> statement-breakpoint
DROP INDEX "job_queued_dedupe"--> statement-breakpoint
DROP INDEX "invoice_number_unique"--> statement-breakpoint
DROP INDEX "push_subscription_endpoint"--> statement-breakpoint
DROP INDEX "terminal_name_unique"--> statement-breakpoint
DROP INDEX "terminal_one_default"--> statement-breakpoint
DROP INDEX "trip_number_unique"--> statement-breakpoint
CREATE UNIQUE INDEX "user_email_unique" ON "user" USING btree (tenant_id,"email")--> statement-breakpoint
CREATE UNIQUE INDEX "user_username_unique" ON "user" USING btree (tenant_id,"username")--> statement-breakpoint
CREATE UNIQUE INDEX "principal_issuer_subject_unique" ON "principal" USING btree (tenant_id,"issuer","subject")--> statement-breakpoint
CREATE UNIQUE INDEX "trailer_unit_number_active" ON "trailer" USING btree (tenant_id,lower("unit_number")) WHERE "trailer"."archived_at" is null--> statement-breakpoint
CREATE UNIQUE INDEX "truck_unit_number_active" ON "truck" USING btree (tenant_id,lower("unit_number")) WHERE "truck"."archived_at" is null--> statement-breakpoint
CREATE UNIQUE INDEX "customer_name_active" ON "customer" USING btree (tenant_id,lower("name")) WHERE "customer"."archived_at" is null--> statement-breakpoint
CREATE UNIQUE INDEX "expense_external_ref_unique" ON "expense" USING btree (tenant_id,"source","external_ref") WHERE "expense"."external_ref" is not null--> statement-breakpoint
CREATE UNIQUE INDEX "job_queued_dedupe" ON "job" USING btree (coalesce("tenant_id", '00000000-0000-0000-0000-000000000000'::uuid),"dedupe_key") WHERE "job"."status" = 'queued'--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_number_unique" ON "invoice" USING btree (tenant_id,lower("invoice_number"))--> statement-breakpoint
CREATE UNIQUE INDEX "push_subscription_endpoint" ON "push_subscription" USING btree ("tenant_id","endpoint")--> statement-breakpoint
CREATE UNIQUE INDEX "terminal_name_unique" ON "terminal" USING btree (tenant_id,lower("name"))--> statement-breakpoint
CREATE UNIQUE INDEX "terminal_one_default" ON "terminal" USING btree (tenant_id,"is_default") WHERE "terminal"."is_default"--> statement-breakpoint
CREATE UNIQUE INDEX "trip_number_unique" ON "trip" USING btree (tenant_id,lower("trip_number"))--> statement-breakpoint
CREATE TABLE "tenant_setting" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL REFERENCES "tenant"("id"),
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_setting_tenant_id_key_pk" PRIMARY KEY("tenant_id","key")
)--> statement-breakpoint
INSERT INTO "tenant_setting" ("tenant_id", "key", "value", "updated_at")
  SELECT '00000000-0000-0000-0000-000000000001', "key", "value", "updated_at" FROM "settings"
  WHERE "key" = 'documents.required_default' OR "key" LIKE 'compliance_scan:%'--> statement-breakpoint
DELETE FROM "settings" WHERE "key" = 'documents.required_default' OR "key" LIKE 'compliance_scan:%'--> statement-breakpoint
CREATE OR REPLACE FUNCTION events_notify() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('olliefms_events', NEW.tenant_id::text || ':' || NEW.id::text);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql--> statement-breakpoint
CREATE OR REPLACE FUNCTION notification_notify() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('olliefms_notifications', NEW.tenant_id::text || ':' || NEW.id::text);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql--> statement-breakpoint
ALTER TABLE "account" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "account" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "account" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "account_link" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "account_link" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "account_link" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "admin_audit" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "admin_audit" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "admin_audit" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "auth_failure" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "auth_failure" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "auth_failure" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "auth_known_network" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "auth_known_network" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "auth_known_network" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "blob" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "blob" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "blob" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "check_call" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "check_call" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "check_call" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "customer" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "customer" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "device" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "device" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "device" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "device_credential" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "device_credential" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "device_credential" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "document" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "document" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "document" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "document_access" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "document_access" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "document_access" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "document_audience" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "document_audience" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "document_audience" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "document_link" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "document_link" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "document_link" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "document_page" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "document_page" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "document_page" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "driver" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "driver" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "driver" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "events" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "events" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "events" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "expense" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "expense" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "expense" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "facility" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "facility" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "facility" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "idempotency_keys" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "idempotency_keys" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "idempotency_keys" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "invoice" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "invoice" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "invoice" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "invoice_line" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "invoice_line" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "invoice_line" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "invoice_number_counter" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "invoice_number_counter" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "invoice_number_counter" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "job" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "job" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "job" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "jwks" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "jwks" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "jwks" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "load" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "load" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "load" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "load_booked_rate_item" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "load_booked_rate_item" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "load_booked_rate_item" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "load_number_counter" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "load_number_counter" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "load_number_counter" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "load_rate_item" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "load_rate_item" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "load_rate_item" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "load_stop" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "load_stop" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "load_stop" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "module_connect_state" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "module_connect_state" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "module_connect_state" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "module_state" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "module_state" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "module_state" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "notification" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "notification" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "notification" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "notification_audience" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "notification_audience" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "notification_audience" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "notification_setting" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "notification_setting" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "notification_setting" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "oauth_access_token" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "oauth_access_token" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "oauth_access_token" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "oauth_client" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "oauth_client" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "oauth_client" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "oauth_client_assertion" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "oauth_client_assertion" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "oauth_client_assertion" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "oauth_client_resource" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "oauth_client_resource" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "oauth_client_resource" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "oauth_consent" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "oauth_consent" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "oauth_consent" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "oauth_refresh_token" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "oauth_resource" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "oauth_resource" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "oauth_resource" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "passkey" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "passkey" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "passkey" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "position" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "position" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "position" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "principal" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "principal" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "principal" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "push_subscription" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "push_subscription" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "push_subscription" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "session" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "session" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "session" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "terminal" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "terminal" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "terminal" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "trailer" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "trailer" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "trailer" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "trailer_hitch" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "trailer_hitch" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "trailer_hitch" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "trip" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "trip" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "trip" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "trip_number_counter" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "trip_number_counter" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "trip_number_counter" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "trip_pay_snapshot" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "trip_stop" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "trip_stop" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "trip_stop" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "trip_trailer" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "trip_trailer" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "trip_trailer" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "truck" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "truck" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "truck" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "truck_seat" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "truck_seat" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "truck_seat" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "user" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "user" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "user" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "verification" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "verification" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "verification" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "webhook" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "webhook" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "webhook" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "webhook_delivery" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "webhook_delivery" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "webhook_delivery" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "tenant_setting" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "tenant_setting" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenant_setting" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
