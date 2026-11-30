ALTER TABLE "session" ADD COLUMN "scopes" text[];--> statement-breakpoint
ALTER TABLE "device_sessions" ADD COLUMN "scopes" text[];--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_scopes_not_empty" CHECK ("session"."scopes" IS NULL OR cardinality("session"."scopes") > 0);--> statement-breakpoint
ALTER TABLE "device_sessions" ADD CONSTRAINT "device_sessions_scopes_not_empty" CHECK ("device_sessions"."scopes" IS NULL OR cardinality("device_sessions"."scopes") > 0);--> statement-breakpoint
-- A narrowed session or device stored role names. They are not translated into
-- scopes: the sessions are deleted and the devices revoked, so each caller signs
-- in or enrols again. Rows that were never narrowed are untouched.
DELETE FROM "session" WHERE "roles" IS NOT NULL;--> statement-breakpoint
UPDATE "device_sessions" SET "revoked_at" = now()
  WHERE "roles" IS NOT NULL AND "revoked_at" IS NULL;--> statement-breakpoint
DELETE FROM "session" WHERE "device_session_id" IN (
  SELECT "id" FROM "device_sessions" WHERE "roles" IS NOT NULL
);--> statement-breakpoint
ALTER TABLE "session" DROP COLUMN "roles";--> statement-breakpoint
ALTER TABLE "device_sessions" DROP COLUMN "roles";
