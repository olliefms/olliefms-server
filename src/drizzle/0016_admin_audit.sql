CREATE TABLE "admin_audit" (
	"id" uuid PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"command" text NOT NULL,
	"target" text,
	"os_user" text NOT NULL,
	"result" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "admin_audit_result" CHECK ("admin_audit"."result" IN ('ok', 'refused'))
);
