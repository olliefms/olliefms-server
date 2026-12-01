-- Device sessions are removed (truck-bound device credentials replace them).
-- Hand-ordered: every credential a device session made is deleted while the
-- columns that name them still exist, then the columns and the table go. The
-- lock keeps a server still running from committing a device-bound session
-- or passkey between the delete and the drop, which would leave it alive.
LOCK TABLE "device_sessions", "session", "passkey", "auth_failure" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DELETE FROM "session" WHERE "device_session_id" IS NOT NULL;--> statement-breakpoint
DELETE FROM "passkey" WHERE "minted_by_device_session_id" IS NOT NULL;--> statement-breakpoint
DELETE FROM "auth_failure" WHERE "key" LIKE 'dev:%';--> statement-breakpoint
DROP INDEX "passkey_mintedByDeviceSessionId_idx";--> statement-breakpoint
DROP INDEX "session_deviceSessionId_idx";--> statement-breakpoint
ALTER TABLE "passkey" DROP COLUMN "minted_by_device_session_id";--> statement-breakpoint
ALTER TABLE "session" DROP COLUMN "device_session_id";--> statement-breakpoint
DROP TABLE "device_sessions";
