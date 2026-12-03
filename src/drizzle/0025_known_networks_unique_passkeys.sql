-- Networks on which an identifier completed a password sign-in (the sign-in
-- limiter's pace skips them for 90 days; src/idp/LIMITER.md), and one row per
-- passkey credential id. Later duplicates of a credential id are removed first,
-- keeping the oldest (by created_at, then id; a row with no created_at counts
-- as newest), so the unique index can be built.
CREATE TABLE "auth_known_network" (
	"key" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"last_sign_in_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
DROP INDEX "passkey_credentialID_idx";--> statement-breakpoint
ALTER TABLE "auth_known_network" ADD CONSTRAINT "auth_known_network_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_known_network_user_id_idx" ON "auth_known_network" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "auth_known_network_last_sign_in_at_key_idx" ON "auth_known_network" USING btree ("last_sign_in_at","key");--> statement-breakpoint
DELETE FROM "passkey" AS "later"
USING "passkey" AS "kept"
WHERE "later"."credential_id" = "kept"."credential_id"
  AND (
    coalesce("kept"."created_at", 'infinity'::timestamptz) < coalesce("later"."created_at", 'infinity'::timestamptz)
    OR (
      coalesce("kept"."created_at", 'infinity'::timestamptz) = coalesce("later"."created_at", 'infinity'::timestamptz)
      AND "kept"."id" < "later"."id"
    )
  );--> statement-breakpoint
CREATE UNIQUE INDEX "passkey_credentialID_idx" ON "passkey" USING btree ("credential_id");