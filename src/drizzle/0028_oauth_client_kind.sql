ALTER TABLE "oauth_client" ADD COLUMN "kind" text DEFAULT 'interactive' NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_client" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "oauth_client" ADD COLUMN "last_used_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "oauth_client_kind_created_idx" ON "oauth_client" USING btree ("kind","created_at");--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_kind" CHECK ("oauth_client"."kind" in ('interactive', 'service', 'dynamic'));--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_service_grant" CHECK (("oauth_client"."kind" = 'service') = coalesce('client_credentials' = any("oauth_client"."grant_types"), false));--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_dynamic_public" CHECK ("oauth_client"."kind" <> 'dynamic' or ("oauth_client"."token_endpoint_auth_method" = 'none' and coalesce("oauth_client"."skip_consent", false) = false));--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_service_confidential" CHECK ("oauth_client"."kind" <> 'service' or "oauth_client"."token_endpoint_auth_method" in ('client_secret_basic', 'client_secret_post'));