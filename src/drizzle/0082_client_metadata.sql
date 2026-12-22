-- Clients known by the address of their metadata document (IDP_CIMD). Such an
-- address is the same for every tenant, so a client id is unique per tenant and
-- no longer across them, and the tables that name a client refer to the pair.
-- The foreign keys are written by hand: drizzle leaves tenant_id undeclared
-- (src/db/schema/tenant.ts). A token, consent or resource
-- link and its client are always written in one tenant, so existing rows fit.
ALTER TABLE "oauth_access_token" DROP CONSTRAINT "oauth_access_token_client_id_oauth_client_client_id_fk";--> statement-breakpoint
ALTER TABLE "oauth_client_resource" DROP CONSTRAINT "oauth_client_resource_client_id_oauth_client_client_id_fk";--> statement-breakpoint
ALTER TABLE "oauth_consent" DROP CONSTRAINT "oauth_consent_client_id_oauth_client_client_id_fk";--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" DROP CONSTRAINT "oauth_refresh_token_client_id_oauth_client_client_id_fk";--> statement-breakpoint
ALTER TABLE "oauth_client" DROP CONSTRAINT "oauth_client_client_id_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_client_tenant_client_id" ON "oauth_client" USING btree (tenant_id,"client_id");--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_client_fk" FOREIGN KEY ("tenant_id","client_id") REFERENCES "public"."oauth_client"("tenant_id","client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_client_resource" ADD CONSTRAINT "oauth_client_resource_client_fk" FOREIGN KEY ("tenant_id","client_id") REFERENCES "public"."oauth_client"("tenant_id","client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_consent" ADD CONSTRAINT "oauth_consent_client_fk" FOREIGN KEY ("tenant_id","client_id") REFERENCES "public"."oauth_client"("tenant_id","client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_client_fk" FOREIGN KEY ("tenant_id","client_id") REFERENCES "public"."oauth_client"("tenant_id","client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_client" DROP CONSTRAINT "oauth_client_kind";--> statement-breakpoint
ALTER TABLE "oauth_client" DROP CONSTRAINT "oauth_client_dynamic_public";--> statement-breakpoint
ALTER TABLE "oauth_client" ADD COLUMN "metadata_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_metadata_expiry" CHECK (("oauth_client"."kind" = 'metadata') = ("oauth_client"."metadata_expires_at" is not null));--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_kind" CHECK ("oauth_client"."kind" in ('interactive', 'service', 'dynamic', 'metadata'));--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_dynamic_public" CHECK ("oauth_client"."kind" not in ('dynamic', 'metadata') or ("oauth_client"."token_endpoint_auth_method" = 'none' and coalesce("oauth_client"."skip_consent", false) = false));
