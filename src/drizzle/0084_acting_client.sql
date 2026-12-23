-- The OAuth client whose access token made a change. Nullable without a
-- default, so no row is rewritten. A reader still holding a table, such as a
-- backup, fails the migration after 30 s instead of queueing every write of an
-- event behind the lock.
SET LOCAL lock_timeout = '30s';--> statement-breakpoint
ALTER TABLE "admin_audit" ADD COLUMN "actor_client_id" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "module_connect_state" ADD COLUMN "client_id" text;
