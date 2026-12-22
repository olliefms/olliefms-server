CREATE TABLE "bank_account" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"institution" text,
	"last4" text,
	"csv_format" jsonb,
	"reconciled_through" date,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_account_kind_known" CHECK ("bank_account"."kind" in ('bank', 'card'))
);
--> statement-breakpoint
CREATE TABLE "bank_import" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"bank_account_id" uuid NOT NULL,
	"name" text,
	"added" integer NOT NULL,
	"known" integer NOT NULL,
	"reconciled" integer NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bank_line" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"bank_account_id" uuid NOT NULL,
	"import_id" uuid NOT NULL,
	"posted_on" date NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"description" text NOT NULL,
	"reference" text,
	"fingerprint" text NOT NULL,
	"ignored_at" timestamp with time zone,
	"ignored_by" uuid,
	"ignore_reason" text,
	CONSTRAINT "bank_line_amount_nonzero" CHECK ("bank_line"."amount" <> 0),
	CONSTRAINT "bank_line_ignored_whole" CHECK (("bank_line"."ignored_at" is null) = ("bank_line"."ignored_by" is null) and ("bank_line"."ignored_at" is null) = ("bank_line"."ignore_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "bank_match" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"bank_account_id" uuid NOT NULL,
	"bank_line_id" uuid,
	"cleared_on" date NOT NULL,
	"entry_id" uuid,
	"reconciliation_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bank_match_item" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"match_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"item" text NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"booked" numeric(14, 2) NOT NULL,
	"item_on" date NOT NULL,
	"memo" text NOT NULL,
	CONSTRAINT "bank_match_item_amount_nonzero" CHECK ("bank_match_item"."amount" <> 0)
);
--> statement-breakpoint
CREATE TABLE "bank_reconciliation" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"bank_account_id" uuid NOT NULL,
	"through" date NOT NULL,
	"statement_balance" numeric(14, 2) NOT NULL,
	"book_balance" numeric(14, 2) NOT NULL,
	"outstanding" jsonb NOT NULL,
	"note" text,
	"closed_by" uuid NOT NULL,
	"closed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reopened_by" uuid,
	"reopened_at" timestamp with time zone,
	"reopen_reason" text,
	CONSTRAINT "bank_reconciliation_reopen_whole" CHECK (("bank_reconciliation"."reopened_at" is null) = ("bank_reconciliation"."reopened_by" is null) and ("bank_reconciliation"."reopened_at" is null) = ("bank_reconciliation"."reopen_reason" is null))
);
--> statement-breakpoint
ALTER TABLE "bank_account" ADD CONSTRAINT "bank_account_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_account" ADD CONSTRAINT "bank_account_account_id_ledger_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."ledger_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_account" ADD CONSTRAINT "bank_account_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_import" ADD CONSTRAINT "bank_import_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_import" ADD CONSTRAINT "bank_import_bank_account_id_bank_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "public"."bank_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_import" ADD CONSTRAINT "bank_import_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_line" ADD CONSTRAINT "bank_line_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_line" ADD CONSTRAINT "bank_line_bank_account_id_bank_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "public"."bank_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_line" ADD CONSTRAINT "bank_line_import_id_bank_import_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."bank_import"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_line" ADD CONSTRAINT "bank_line_ignored_by_principal_id_fk" FOREIGN KEY ("ignored_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_match" ADD CONSTRAINT "bank_match_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_match" ADD CONSTRAINT "bank_match_bank_account_id_bank_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "public"."bank_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_match" ADD CONSTRAINT "bank_match_bank_line_id_bank_line_id_fk" FOREIGN KEY ("bank_line_id") REFERENCES "public"."bank_line"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_match" ADD CONSTRAINT "bank_match_entry_id_ledger_entry_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."ledger_entry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_match" ADD CONSTRAINT "bank_match_reconciliation_id_bank_reconciliation_id_fk" FOREIGN KEY ("reconciliation_id") REFERENCES "public"."bank_reconciliation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_match" ADD CONSTRAINT "bank_match_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_match_item" ADD CONSTRAINT "bank_match_item_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_match_item" ADD CONSTRAINT "bank_match_item_match_id_bank_match_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."bank_match"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_reconciliation" ADD CONSTRAINT "bank_reconciliation_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_reconciliation" ADD CONSTRAINT "bank_reconciliation_bank_account_id_bank_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "public"."bank_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_reconciliation" ADD CONSTRAINT "bank_reconciliation_closed_by_principal_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_reconciliation" ADD CONSTRAINT "bank_reconciliation_reopened_by_principal_id_fk" FOREIGN KEY ("reopened_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bank_account_ledger_account" ON "bank_account" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "bank_import_account_idx" ON "bank_import" USING btree ("bank_account_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_line_once" ON "bank_line" USING btree ("bank_account_id","fingerprint");--> statement-breakpoint
CREATE INDEX "bank_line_on_idx" ON "bank_line" USING btree ("bank_account_id","posted_on","id");--> statement-breakpoint
CREATE INDEX "bank_line_import_idx" ON "bank_line" USING btree ("import_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_match_line" ON "bank_match" USING btree ("bank_line_id") WHERE "bank_match"."bank_line_id" is not null;--> statement-breakpoint
CREATE INDEX "bank_match_account_idx" ON "bank_match" USING btree ("bank_account_id","cleared_on");--> statement-breakpoint
CREATE INDEX "bank_match_reconciliation_idx" ON "bank_match" USING btree ("reconciliation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_match_item_once" ON "bank_match_item" USING btree ("match_id","item");--> statement-breakpoint
CREATE INDEX "bank_match_item_item_idx" ON "bank_match_item" USING btree ("item");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_reconciliation_live" ON "bank_reconciliation" USING btree ("bank_account_id","through") WHERE "bank_reconciliation"."reopened_at" is null;--> statement-breakpoint
ALTER TABLE "bank_account" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "bank_account" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bank_account" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "bank_import" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "bank_import" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bank_import" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "bank_line" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "bank_line" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bank_line" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "bank_match" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "bank_match" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bank_match" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "bank_match_item" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "bank_match_item" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bank_match_item" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "bank_reconciliation" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "bank_reconciliation" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "bank_reconciliation" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
