CREATE TABLE "invoice" (
	"id" uuid PRIMARY KEY NOT NULL,
	"invoice_number" text NOT NULL,
	"customer_id" uuid NOT NULL,
	"load_id" uuid NOT NULL,
	"invoiced_on" date NOT NULL,
	"due_on" date NOT NULL,
	"payment_terms_days" integer,
	"bill_to_name" text NOT NULL,
	"bill_to_line1" text,
	"bill_to_line2" text,
	"bill_to_city" text,
	"bill_to_state" text,
	"bill_to_postal_code" text,
	"bill_to_country" text,
	"bill_to_emails" text[] DEFAULT '{}'::text[] NOT NULL,
	"bill_to_mc_number" text,
	"total" numeric(12, 2) NOT NULL,
	"notes" text,
	"paid_on" date,
	"paid_at" timestamp with time zone,
	"paid_by" uuid,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"status" text GENERATED ALWAYS AS (case when voided_at is not null then 'void' when paid_on is not null then 'paid' else 'issued' end) STORED NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_due_after_date" CHECK ("invoice"."due_on" >= "invoice"."invoiced_on"),
	CONSTRAINT "invoice_terms_range" CHECK ("invoice"."payment_terms_days" between 0 and 365),
	CONSTRAINT "invoice_paid_whole" CHECK (("invoice"."paid_on" is null) = ("invoice"."paid_at" is null) and ("invoice"."paid_on" is null) = ("invoice"."paid_by" is null)),
	CONSTRAINT "invoice_void_whole" CHECK (("invoice"."voided_at" is null) = ("invoice"."voided_by" is null)
        and ("invoice"."voided_at" is null) = ("invoice"."void_reason" is null)),
	CONSTRAINT "invoice_void_unpaid" CHECK ("invoice"."voided_at" is null or "invoice"."paid_on" is null)
);
--> statement-breakpoint
CREATE TABLE "invoice_line" (
	"id" uuid PRIMARY KEY NOT NULL,
	"invoice_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"description" text,
	"amount" numeric(12, 2) NOT NULL,
	CONSTRAINT "invoice_line_position_range" CHECK ("invoice_line"."position" >= 1),
	CONSTRAINT "invoice_line_type_known" CHECK ("invoice_line"."type" in ('linehaul', 'fuel_surcharge', 'detention', 'layover', 'lumper', 'stop_off', 'tonu', 'accessorial', 'other'))
);
--> statement-breakpoint
CREATE TABLE "invoice_number_counter" (
	"year" integer PRIMARY KEY NOT NULL,
	"last" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "invoice_emails" text[] DEFAULT '{}'::text[] NOT NULL;
--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "payment_terms_days" integer;
--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "credit_limit" numeric(12, 2);
--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "mc_number" text;
--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "dot_number" text;
--> statement-breakpoint
ALTER TABLE "load" ADD COLUMN "invoice_id" uuid;
--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_customer_id_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_paid_by_principal_id_fk" FOREIGN KEY ("paid_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_voided_by_principal_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_invoice_id_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoice"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_number_unique" ON "invoice" USING btree (lower("invoice_number"));
--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_load_live" ON "invoice" USING btree ("load_id") WHERE "invoice"."voided_at" is null;
--> statement-breakpoint
CREATE INDEX "invoice_load_idx" ON "invoice" USING btree ("load_id");
--> statement-breakpoint
CREATE INDEX "invoice_customer_idx" ON "invoice" USING btree ("customer_id");
--> statement-breakpoint
CREATE INDEX "invoice_status_idx" ON "invoice" USING btree ("status");
--> statement-breakpoint
CREATE INDEX "invoice_number_trgm_idx" ON "invoice" USING gin ("invoice_number" gin_trgm_ops);
--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_line_position" ON "invoice_line" USING btree ("invoice_id","position");
--> statement-breakpoint
ALTER TABLE "load" ADD CONSTRAINT "load_invoice_id_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoice"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "load_invoice_unique" ON "load" USING btree ("invoice_id");
--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_payment_terms_range" CHECK ("customer"."payment_terms_days" between 0 and 365);
--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_credit_limit_range" CHECK ("customer"."credit_limit" >= 0);
--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_mc_number_digits" CHECK ("customer"."mc_number" ~ '^[0-9]{1,8}$');
--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_dot_number_digits" CHECK ("customer"."dot_number" ~ '^[0-9]{1,8}$');
--> statement-breakpoint
-- Invoice emails take over the single billing email.
UPDATE "customer" SET "invoice_emails" = ARRAY[lower("billing_email")] WHERE "billing_email" IS NOT NULL;
--> statement-breakpoint
-- Every load invoiced so far gets an invoice record: its number (made unique,
-- and made up from the load number where it had none), its date, due the same
-- day (no payment terms existed), the customer's billing details as they are
-- now and the load's revenue lines.
CREATE TEMP TABLE "migrated_invoice" AS
SELECT "hex", (substr("hex", 1, 8) || '-' || substr("hex", 9, 4) || '-' || substr("hex", 13, 4) || '-' || substr("hex", 17, 4) || '-' || substr("hex", 21, 12))::uuid AS "id", "load_id", "number"
FROM (
  SELECT (lpad(to_hex((extract(epoch from l."invoiced_at") * 1000)::bigint), 12, '0') || '7' || substr(md5(random()::text), 1, 3) || '8' || substr(md5(random()::text), 1, 15)) AS "hex", l."id" AS "load_id",
    CASE WHEN row_number() OVER (PARTITION BY lower(coalesce(l."invoice_number", 'INV-' || l."load_number")) ORDER BY l."invoiced_at", l."id") = 1
      THEN coalesce(l."invoice_number", 'INV-' || l."load_number")
      ELSE coalesce(l."invoice_number", 'INV-' || l."load_number") || '-' || row_number() OVER (PARTITION BY lower(coalesce(l."invoice_number", 'INV-' || l."load_number")) ORDER BY l."invoiced_at", l."id")
    END AS "number"
  FROM "load" l WHERE l."invoiced_at" IS NOT NULL
) n;
--> statement-breakpoint
INSERT INTO "invoice" ("id", "invoice_number", "customer_id", "load_id", "invoiced_on", "due_on", "payment_terms_days", "bill_to_name", "bill_to_line1", "bill_to_line2", "bill_to_city", "bill_to_state", "bill_to_postal_code", "bill_to_country", "bill_to_emails", "bill_to_mc_number", "total", "created_by", "created_at", "updated_at")
SELECT m."id", m."number", l."customer_id", l."id", l."invoiced_on", l."invoiced_on", NULL, c."name", c."billing_line1", c."billing_line2", c."billing_city", c."billing_state", c."billing_postal_code", c."billing_country", c."invoice_emails", NULL,
  coalesce((SELECT sum(r."amount") FROM "load_rate_item" r WHERE r."load_id" = l."id"), 0), l."invoiced_by", l."invoiced_at", l."invoiced_at"
FROM "migrated_invoice" m JOIN "load" l ON l."id" = m."load_id" JOIN "customer" c ON c."id" = l."customer_id";
--> statement-breakpoint
INSERT INTO "invoice_line" ("id", "invoice_id", "position", "type", "description", "amount")
SELECT gen_random_uuid(), m."id", r."position", r."type", r."description", r."amount"
FROM "migrated_invoice" m JOIN "load_rate_item" r ON r."load_id" = m."load_id";
--> statement-breakpoint
UPDATE "load" l SET "invoice_id" = m."id" FROM "migrated_invoice" m WHERE m."load_id" = l."id";
--> statement-breakpoint
DROP TABLE "migrated_invoice";
--> statement-breakpoint
ALTER TABLE "load" DROP CONSTRAINT "load_invoice_whole";
--> statement-breakpoint
ALTER TABLE "load" DROP CONSTRAINT "load_invoice_after_cancel";
--> statement-breakpoint
ALTER TABLE "load" DROP CONSTRAINT "load_invoiced_by_principal_id_fk";
--> statement-breakpoint
ALTER TABLE "load" drop column "status";
--> statement-breakpoint
ALTER TABLE "customer" DROP COLUMN "billing_email";
--> statement-breakpoint
ALTER TABLE "load" DROP COLUMN "invoiced_at";
--> statement-breakpoint
ALTER TABLE "load" DROP COLUMN "invoiced_by";
--> statement-breakpoint
ALTER TABLE "load" DROP COLUMN "invoice_number";
--> statement-breakpoint
ALTER TABLE "load" DROP COLUMN "invoiced_on";
--> statement-breakpoint
ALTER TABLE "load" ADD COLUMN "status" text GENERATED ALWAYS AS (case when invoice_id is not null then 'invoiced' when cancelled_at is not null then 'cancelled' else 'open' end) STORED NOT NULL;
--> statement-breakpoint
CREATE INDEX "load_status_idx" ON "load" USING btree ("status");
--> statement-breakpoint
ALTER TABLE "load" ADD CONSTRAINT "load_invoice_after_cancel" CHECK ("load"."invoice_id" is null or "load"."cancelled_at" is null or "load"."cancel_reason" = 'tonu');
