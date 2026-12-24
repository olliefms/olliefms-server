CREATE TABLE "company_identity" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"linked_by" text NOT NULL,
	"linked_at" timestamp with time zone NOT NULL,
	"last_sign_in_at" timestamp with time zone NOT NULL,
	CONSTRAINT "company_identity_linked_by" CHECK ("company_identity"."linked_by" in ('email', 'sign-in'))
);
--> statement-breakpoint
CREATE TABLE "company_sign_in" (
	"tenant_id" uuid PRIMARY KEY DEFAULT ollie_current_tenant() NOT NULL,
	"config_id" uuid NOT NULL,
	"name" text NOT NULL,
	"issuer" text NOT NULL,
	"client_id" text NOT NULL,
	"client_secret_sealed" text,
	"enabled" boolean NOT NULL,
	"required" boolean NOT NULL,
	"match_email" boolean NOT NULL,
	"recheck_days" integer NOT NULL,
	"proven_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_sign_in_required_enabled" CHECK ("company_sign_in"."enabled" or not "company_sign_in"."required"),
	CONSTRAINT "company_sign_in_recheck_days" CHECK ("company_sign_in"."recheck_days" between 1 and 90)
);
--> statement-breakpoint
CREATE TABLE "company_sign_in_attempt" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"state_hash" text NOT NULL,
	"browser_hash" text NOT NULL,
	"config_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"nonce" text NOT NULL,
	"code_verifier" text NOT NULL,
	"oauth_query" text NOT NULL,
	"subject" text,
	"shown_as" text,
	"user_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "company_sign_in_attempt_state_hash_unique" UNIQUE("state_hash"),
	CONSTRAINT "company_sign_in_attempt_stage" CHECK ("company_sign_in_attempt"."stage" in ('sent', 'spent', 'unknown', 'matched')),
	CONSTRAINT "company_sign_in_attempt_unknown" CHECK ("company_sign_in_attempt"."stage" <> 'unknown' or "company_sign_in_attempt"."subject" is not null),
	CONSTRAINT "company_sign_in_attempt_matched" CHECK (("company_sign_in_attempt"."stage" = 'matched') = ("company_sign_in_attempt"."user_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "company_identity" ADD CONSTRAINT "company_identity_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_sign_in" ADD CONSTRAINT "company_sign_in_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_sign_in_attempt" ADD CONSTRAINT "company_sign_in_attempt_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "company_identity_subject" ON "company_identity" USING btree (tenant_id,"issuer","subject");--> statement-breakpoint
CREATE UNIQUE INDEX "company_identity_user" ON "company_identity" USING btree (tenant_id,"user_id");--> statement-breakpoint
ALTER TABLE "company_identity" ADD CONSTRAINT "company_identity_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_sign_in_attempt" ADD CONSTRAINT "company_sign_in_attempt_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_identity" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "company_identity" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "company_identity" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "company_sign_in" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "company_sign_in" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "company_sign_in" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "company_sign_in_attempt" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "company_sign_in_attempt" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "company_sign_in_attempt" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));
