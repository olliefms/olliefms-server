-- Every session that exists was made by the legacy instance at /v1/auth (the
-- authorization server had no sign-in of its own before this). The default
-- exists only to fill those rows: it is dropped at once, so a session written
-- without a kind fails.
ALTER TABLE "session" ADD COLUMN "kind" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "session" ALTER COLUMN "kind" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_kind_known" CHECK ("session"."kind" IN ('legacy', 'idp'));--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_idp_unnarrowed" CHECK ("session"."kind" <> 'idp' OR "session"."scopes" IS NULL);
