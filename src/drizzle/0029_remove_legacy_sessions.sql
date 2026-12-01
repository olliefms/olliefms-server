-- No /v1 session survives #18: only the authorization server makes sessions
-- (kind 'idp'). Stop the old server first: a legacy session it writes after
-- this fails the new CHECK. IdP sessions, refresh tokens and consents from
-- /idp sign-ins, passwords, passkeys and the name: limiter rows are kept.
-- A server still holding one of these tables fails the migration after 30 s
-- instead of queueing every later request behind the lock.
SET LOCAL lock_timeout = '30s';--> statement-breakpoint
LOCK TABLE "session", "oauth_access_token", "oauth_refresh_token", "auth_failure", "auth_known_network" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
-- Grants made in a legacy session go first, with the access tokens of their
-- refresh tokens: deleting the session would set their session_id to NULL,
-- and a refresh with no session is allowed, so they would work again.
DELETE FROM "oauth_access_token"
  WHERE "session_id" IN (SELECT "id" FROM "session" WHERE "kind" <> 'idp')
     OR "refresh_id" IN (SELECT "id" FROM "oauth_refresh_token"
                         WHERE "session_id" IN (SELECT "id" FROM "session" WHERE "kind" <> 'idp'));--> statement-breakpoint
DELETE FROM "oauth_refresh_token"
  WHERE "session_id" IN (SELECT "id" FROM "session" WHERE "kind" <> 'idp');--> statement-breakpoint
DELETE FROM "session" WHERE "kind" <> 'idp';--> statement-breakpoint
-- The email identifier signed in only on the removed /v1/auth/sign-in/email:
-- mail:<email>, mail:<email> net:<network> and pace:mail:<email>.
DELETE FROM "auth_failure" WHERE "key" LIKE 'mail:%' OR "key" LIKE 'pace:mail:%';--> statement-breakpoint
DELETE FROM "auth_known_network" WHERE "key" LIKE 'mail:%';--> statement-breakpoint
ALTER TABLE "session" DROP CONSTRAINT "session_scopes_not_empty";--> statement-breakpoint
ALTER TABLE "session" DROP CONSTRAINT "session_kind_known";--> statement-breakpoint
ALTER TABLE "session" DROP CONSTRAINT "session_idp_unnarrowed";--> statement-breakpoint
ALTER TABLE "session" DROP COLUMN "scopes";--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_kind_idp" CHECK ("session"."kind" = 'idp');
