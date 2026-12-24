-- The OAuth client whose access token made a change. Nullable without a
-- default, so no row is rewritten. A reader still holding a table, such as a
-- backup, makes the migration step aside (src/db/migrate.ts) instead of queueing
-- every write of an event behind the lock.
ALTER TABLE "admin_audit" ADD COLUMN "actor_client_id" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "module_connect_state" ADD COLUMN "client_id" text;
