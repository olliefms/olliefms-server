CREATE TABLE "principal" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"display_name" text NOT NULL,
	"username" text,
	"name" text,
	"email" text,
	"email_verified" boolean DEFAULT false NOT NULL,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "principal_issuer_subject_unique" UNIQUE("issuer","subject"),
	CONSTRAINT "principal_kind" CHECK ("principal"."kind" in ('user', 'service', 'device')),
	CONSTRAINT "principal_status" CHECK ("principal"."status" in ('active', 'disabled'))
);
--> statement-breakpoint
-- Hand-ordered: the table, then a principal for every existing user, then the key
-- that requires one. No user is changed. The lock keeps a user from being written
-- between the copy and the key.
LOCK TABLE "user" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- 'builtin' is BUILTIN_ISSUER (src/core/auth/directory.ts). A real address is the
-- rule of isRealEmail (src/core/auth/email.ts): it has an @, and its domain is
-- not invalid or under .invalid, whatever the case or trailing dots.
INSERT INTO "principal"
	("id", "kind", "issuer", "subject", "status", "display_name", "username", "name", "email", "email_verified")
SELECT
	u."id",
	'user',
	'builtin',
	u."id"::text,
	CASE WHEN u."status" = 'active' THEN 'active' ELSE 'disabled' END,
	COALESCE(NULLIF(u."username", ''), NULLIF(u."name", ''), u."id"::text),
	u."username",
	u."name",
	CASE WHEN address.real THEN u."email" END,
	CASE WHEN address.real THEN u."email_verified" ELSE false END
FROM "user" u
CROSS JOIN LATERAL (
	SELECT position('@' in u."email") > 0
		AND rtrim(lower(regexp_replace(u."email", '^.*@', '')), '.') !~ '(^|\.)invalid$' AS real
) address;
--> statement-breakpoint
-- DEFERRABLE INITIALLY DEFERRED, so a user and its principal can be written in
-- either order in one transaction, and a user without one cannot commit. drizzle
-- cannot express this, so its snapshot records the key without it.
ALTER TABLE "user" ADD CONSTRAINT "user_id_principal_id_fk" FOREIGN KEY ("id") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;
