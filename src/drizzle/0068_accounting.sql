-- The general ledger (AC1 to AC16). Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "accounting_book" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"starts_on" date NOT NULL,
	"fiscal_year_start_month" integer DEFAULT 1 NOT NULL,
	"basis" text DEFAULT 'accrual' NOT NULL,
	"accrue_revenue" boolean DEFAULT true NOT NULL,
	"accrue_driver_pay" boolean DEFAULT true NOT NULL,
	"closed_through" date,
	"last_entry_number" integer DEFAULT 0 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "accounting_book_basis_known" CHECK ("accounting_book"."basis" in ('accrual', 'cash')),
	CONSTRAINT "accounting_book_fiscal_month" CHECK ("accounting_book"."fiscal_year_start_month" between 1 and 12)
);
--> statement-breakpoint
CREATE TABLE "accounting_close" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"through" date NOT NULL,
	"note" text,
	"closed_by" uuid NOT NULL,
	"closed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reopened_by" uuid,
	"reopened_at" timestamp with time zone,
	"reopen_reason" text,
	CONSTRAINT "accounting_close_reopen_whole" CHECK (("accounting_close"."reopened_at" is null) = ("accounting_close"."reopened_by" is null) and ("accounting_close"."reopened_at" is null) = ("accounting_close"."reopen_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "ledger_account" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"control" text,
	"description" text,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_account_type_known" CHECK ("ledger_account"."type" in ('asset', 'liability', 'equity', 'income', 'expense')),
	CONSTRAINT "ledger_account_control_kept" CHECK ("ledger_account"."control" is null or "ledger_account"."archived_at" is null)
);
--> statement-breakpoint
CREATE TABLE "ledger_dirty" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" bigserial PRIMARY KEY NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" uuid NOT NULL,
	"error" text,
	"failed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ledger_entry" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"number" integer NOT NULL,
	"kind" text NOT NULL,
	"entry_on" date NOT NULL,
	"belongs_on" date NOT NULL,
	"memo" text NOT NULL,
	"source_kind" text,
	"source_id" uuid,
	"movement" text,
	"signature" text,
	"reverses_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_entry_kind_known" CHECK ("ledger_entry"."kind" in ('posted', 'manual', 'reversal')),
	CONSTRAINT "ledger_entry_reversal" CHECK (("ledger_entry"."kind" = 'reversal') = ("ledger_entry"."reverses_id" is not null)),
	CONSTRAINT "ledger_entry_posted_whole" CHECK ("ledger_entry"."kind" <> 'posted' or ("ledger_entry"."source_kind" is not null and "ledger_entry"."source_id" is not null and "ledger_entry"."movement" is not null and "ledger_entry"."signature" is not null)),
	CONSTRAINT "ledger_entry_not_early" CHECK ("ledger_entry"."entry_on" >= "ledger_entry"."belongs_on")
);
--> statement-breakpoint
CREATE TABLE "ledger_export" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"number" integer NOT NULL,
	"through" date NOT NULL,
	"basis" text NOT NULL,
	"entry_count" integer NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ledger_export_entry" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"export_id" uuid NOT NULL,
	"entry_id" uuid NOT NULL,
	"basis" text NOT NULL,
	CONSTRAINT "ledger_export_entry_entry_id_basis_pk" PRIMARY KEY("entry_id","basis")
);
--> statement-breakpoint
CREATE TABLE "ledger_line" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"entry_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"account_id" uuid NOT NULL,
	"rule_key" text,
	"amount" numeric(14, 2) NOT NULL,
	"basis" text NOT NULL,
	"description" text,
	"customer_id" uuid,
	"driver_id" uuid,
	"truck_id" uuid,
	"trailer_id" uuid,
	"trip_id" uuid,
	"load_id" uuid,
	"factor_id" uuid,
	CONSTRAINT "ledger_line_entry_id_position_pk" PRIMARY KEY("entry_id","position"),
	CONSTRAINT "ledger_line_amount_nonzero" CHECK ("ledger_line"."amount" <> 0),
	CONSTRAINT "ledger_line_basis_known" CHECK ("ledger_line"."basis" in ('both', 'accrual', 'cash'))
);
--> statement-breakpoint
CREATE TABLE "posting_rule" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"key" text NOT NULL,
	"effective_from" date NOT NULL,
	"account_id" uuid NOT NULL,
	CONSTRAINT "posting_rule_tenant_id_key_effective_from_pk" PRIMARY KEY("tenant_id","key","effective_from")
);
--> statement-breakpoint
ALTER TABLE "accounting_book" ADD CONSTRAINT "accounting_book_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accounting_book" ADD CONSTRAINT "accounting_book_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accounting_close" ADD CONSTRAINT "accounting_close_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accounting_close" ADD CONSTRAINT "accounting_close_closed_by_principal_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accounting_close" ADD CONSTRAINT "accounting_close_reopened_by_principal_id_fk" FOREIGN KEY ("reopened_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_account" ADD CONSTRAINT "ledger_account_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_dirty" ADD CONSTRAINT "ledger_dirty_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_reverses_id_ledger_entry_id_fk" FOREIGN KEY ("reverses_id") REFERENCES "public"."ledger_entry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entry" ADD CONSTRAINT "ledger_entry_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_export" ADD CONSTRAINT "ledger_export_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_export" ADD CONSTRAINT "ledger_export_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_export_entry" ADD CONSTRAINT "ledger_export_entry_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_export_entry" ADD CONSTRAINT "ledger_export_entry_export_id_ledger_export_id_fk" FOREIGN KEY ("export_id") REFERENCES "public"."ledger_export"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_export_entry" ADD CONSTRAINT "ledger_export_entry_entry_id_ledger_entry_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."ledger_entry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_line" ADD CONSTRAINT "ledger_line_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_line" ADD CONSTRAINT "ledger_line_entry_id_ledger_entry_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."ledger_entry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_line" ADD CONSTRAINT "ledger_line_account_id_ledger_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."ledger_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posting_rule" ADD CONSTRAINT "posting_rule_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posting_rule" ADD CONSTRAINT "posting_rule_account_id_ledger_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."ledger_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "accounting_book_one" ON "accounting_book" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "accounting_close_live" ON "accounting_close" USING btree ("tenant_id","through") WHERE "accounting_close"."reopened_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_account_number" ON "ledger_account" USING btree (tenant_id,lower("number"));--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_account_control" ON "ledger_account" USING btree (tenant_id,"control") WHERE "ledger_account"."control" is not null;--> statement-breakpoint
CREATE INDEX "ledger_dirty_tenant_idx" ON "ledger_dirty" USING btree ("tenant_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_entry_number" ON "ledger_entry" USING btree ("tenant_id","number");--> statement-breakpoint
CREATE INDEX "ledger_entry_reverses_idx" ON "ledger_entry" USING btree ("reverses_id") WHERE "ledger_entry"."reverses_id" is not null;--> statement-breakpoint
CREATE INDEX "ledger_entry_on_idx" ON "ledger_entry" USING btree ("tenant_id","entry_on");--> statement-breakpoint
CREATE INDEX "ledger_entry_source_idx" ON "ledger_entry" USING btree ("source_id","source_kind") WHERE "ledger_entry"."source_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_export_number" ON "ledger_export" USING btree ("tenant_id","number");--> statement-breakpoint
CREATE INDEX "ledger_export_entry_export_idx" ON "ledger_export_entry" USING btree ("export_id");--> statement-breakpoint
CREATE INDEX "ledger_line_account_idx" ON "ledger_line" USING btree ("account_id");--> statement-breakpoint
ALTER TABLE "accounting_book" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "accounting_book" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "accounting_book" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "ledger_account" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ledger_account" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ledger_account" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "posting_rule" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "posting_rule" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "posting_rule" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "ledger_entry" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ledger_entry" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ledger_entry" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "ledger_line" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ledger_line" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ledger_line" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "ledger_dirty" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ledger_dirty" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ledger_dirty" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "accounting_close" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "accounting_close" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "accounting_close" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "ledger_export" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ledger_export" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ledger_export" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "ledger_export_entry" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ledger_export_entry" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ledger_export_entry" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
-- Entries and lines are facts: a mistake is reversed, never edited (AC2).
CREATE FUNCTION ledger_reject_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$ LANGUAGE plpgsql--> statement-breakpoint
CREATE TRIGGER ledger_entry_append_only BEFORE UPDATE OR DELETE ON ledger_entry FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation()--> statement-breakpoint
CREATE TRIGGER ledger_entry_no_truncate BEFORE TRUNCATE ON ledger_entry FOR EACH STATEMENT EXECUTE FUNCTION ledger_reject_mutation()--> statement-breakpoint
CREATE TRIGGER ledger_line_append_only BEFORE UPDATE OR DELETE ON ledger_line FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation()--> statement-breakpoint
CREATE TRIGGER ledger_line_no_truncate BEFORE TRUNCATE ON ledger_line FOR EACH STATEMENT EXECUTE FUNCTION ledger_reject_mutation()--> statement-breakpoint
-- Both checks below run once a row and look one key up: a plan kept from when
-- the table was small must not read all of it.
-- Debits equal credits on each basis, checked at commit, when the entry is whole.
CREATE FUNCTION ledger_entry_balanced() RETURNS trigger AS $$
DECLARE
  lines integer;
  accrual numeric;
  cash numeric;
BEGIN
  SELECT count(*), coalesce(sum(amount) FILTER (WHERE basis <> 'cash'), 0), coalesce(sum(amount) FILTER (WHERE basis <> 'accrual'), 0)
    INTO lines, accrual, cash FROM ledger_line WHERE entry_id = NEW.id;
  IF lines < 2 OR accrual <> 0 OR cash <> 0 THEN
    RAISE EXCEPTION 'ledger entry % does not balance (% lines, accrual %, cash %)', NEW.number, lines, accrual, cash;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql SET enable_seqscan = off--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_entry_balances AFTER INSERT ON ledger_entry DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_entry_balanced()--> statement-breakpoint
-- A line belongs to an entry made in the same transaction, so none is added to
-- an entry already balanced and committed.
CREATE FUNCTION ledger_line_with_entry() RETURNS trigger AS $$
BEGIN
  PERFORM pg_current_xact_id();
  -- Made by this transaction, or a savepoint of it (whose id comes later).
  IF NOT EXISTS (SELECT 1 FROM ledger_entry WHERE id = NEW.entry_id AND age(xmin) <= 0) THEN
    RAISE EXCEPTION 'ledger lines are added only with their entry';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql SET enable_seqscan = off--> statement-breakpoint
CREATE TRIGGER ledger_line_with_entry BEFORE INSERT ON ledger_line FOR EACH ROW EXECUTE FUNCTION ledger_line_with_entry()--> statement-breakpoint
-- Marks a money record for posting, in the transaction that changed it (AC3).
-- Arguments: the source kind, and the column naming the source. The shared lock
-- (per tenant, the key src/db/locks.ts gives ACCOUNTING_OPEN_LOCK) makes
-- opening the books wait for writes under way, so none is missed: a write
-- either commits before the books list every record, or sees them open.
CREATE FUNCTION ledger_mark_dirty() RETURNS trigger AS $$
DECLARE
  rec jsonb := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  tid uuid := (rec ->> 'tenant_id')::uuid;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(CASE WHEN tid = '00000000-0000-0000-0000-000000000001'
    THEN 478560413541::bigint ELSE hashtextextended(tid::text || ':478560413541', 0) END);
  IF EXISTS (SELECT 1 FROM accounting_book WHERE tenant_id = tid) THEN
    INSERT INTO ledger_dirty (tenant_id, source_kind, source_id) VALUES (tid, TG_ARGV[0], (rec ->> TG_ARGV[1])::uuid);
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql--> statement-breakpoint
CREATE TRIGGER invoice_ledger_dirty AFTER INSERT OR UPDATE OF invoiced_on, voided_at, total ON invoice FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('invoice', 'id')--> statement-breakpoint
CREATE TRIGGER payment_ledger_dirty AFTER INSERT OR UPDATE OF received_on, amount, method, voided_at ON payment FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('payment', 'id')--> statement-breakpoint
CREATE TRIGGER payment_application_ledger_dirty AFTER INSERT OR UPDATE ON payment_application FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('payment', 'payment_id')--> statement-breakpoint
CREATE TRIGGER payment_refund_ledger_dirty AFTER INSERT OR UPDATE ON payment_refund FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('payment', 'payment_id')--> statement-breakpoint
CREATE TRIGGER invoice_adjustment_ledger_dirty AFTER INSERT OR UPDATE ON invoice_adjustment FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('invoice_adjustment', 'id')--> statement-breakpoint
CREATE TRIGGER expense_ledger_dirty AFTER INSERT OR UPDATE OR DELETE ON expense FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('expense', 'id')--> statement-breakpoint
CREATE TRIGGER settlement_ledger_dirty AFTER UPDATE OF approved_at, paid_on ON settlement FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('settlement', 'id')--> statement-breakpoint
CREATE TRIGGER pay_adjustment_ledger_dirty AFTER INSERT OR UPDATE OR DELETE ON pay_adjustment FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('pay_adjustment', 'id')--> statement-breakpoint
CREATE TRIGGER escrow_entry_ledger_dirty AFTER INSERT OR UPDATE OR DELETE ON escrow_entry FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('escrow_entry', 'id')--> statement-breakpoint
CREATE TRIGGER factor_entry_ledger_dirty AFTER INSERT ON factor_entry FOR EACH ROW EXECUTE FUNCTION ledger_mark_dirty('factor_entry', 'id')
