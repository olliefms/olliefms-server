ALTER TABLE "apikey" ADD COLUMN "minted_by_device_session_id" uuid;--> statement-breakpoint
ALTER TABLE "passkey" ADD COLUMN "minted_by_device_session_id" uuid;--> statement-breakpoint
ALTER TABLE "device_sessions" ADD COLUMN "minted_by_device_session_id" uuid;--> statement-breakpoint
CREATE INDEX "apikey_mintedByDeviceSessionId_idx" ON "apikey" USING btree ("minted_by_device_session_id");--> statement-breakpoint
CREATE INDEX "passkey_mintedByDeviceSessionId_idx" ON "passkey" USING btree ("minted_by_device_session_id");--> statement-breakpoint
CREATE INDEX "device_sessions_mintedByDeviceSessionId_idx" ON "device_sessions" USING btree ("minted_by_device_session_id");