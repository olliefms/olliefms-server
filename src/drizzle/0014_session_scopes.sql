ALTER TABLE "session" ADD COLUMN "scopes" text[];--> statement-breakpoint
ALTER TABLE "device_sessions" ADD COLUMN "scopes" text[];--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_scopes_not_empty" CHECK ("session"."scopes" IS NULL OR cardinality("session"."scopes") > 0);--> statement-breakpoint
ALTER TABLE "device_sessions" ADD CONSTRAINT "device_sessions_scopes_not_empty" CHECK ("device_sessions"."scopes" IS NULL OR cardinality("device_sessions"."scopes") > 0);--> statement-breakpoint
-- A narrowed session or device stored role names. They are not translated into
-- scopes: the sessions are deleted and the devices revoked, so each caller signs
-- in or enrols again.
DELETE FROM "session" WHERE "roles" IS NOT NULL;--> statement-breakpoint
-- Revoking a narrowed device cascades as revokeDeviceTree does: every device it
-- minted, at any depth, is revoked too, and the sessions, API keys and passkeys
-- of all of them are deleted. Rows outside those trees are untouched.
WITH RECURSIVE "tree" AS (
  SELECT "id" FROM "device_sessions" WHERE "roles" IS NOT NULL
  UNION
  SELECT "child"."id" FROM "device_sessions" AS "child"
    JOIN "tree" ON "child"."minted_by_device_session_id" = "tree"."id"
), "revoked" AS (
  UPDATE "device_sessions" SET "revoked_at" = now()
    WHERE "id" IN (SELECT "id" FROM "tree") AND "revoked_at" IS NULL
), "sessions" AS (
  DELETE FROM "session" WHERE "device_session_id" IN (SELECT "id" FROM "tree")
), "keys" AS (
  DELETE FROM "apikey" WHERE "minted_by_device_session_id" IN (SELECT "id" FROM "tree")
)
DELETE FROM "passkey" WHERE "minted_by_device_session_id" IN (SELECT "id" FROM "tree");--> statement-breakpoint
ALTER TABLE "session" DROP COLUMN "roles";--> statement-breakpoint
ALTER TABLE "device_sessions" DROP COLUMN "roles";
