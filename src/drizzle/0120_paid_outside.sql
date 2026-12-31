CREATE TABLE "driver_reimbursement" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"paid_on" date NOT NULL,
	"method" text NOT NULL,
	"reference" text,
	"amount" numeric(12, 2) NOT NULL,
	"in_books" boolean DEFAULT false NOT NULL,
	"recorded_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undone_at" timestamp with time zone,
	"undone_by" uuid,
	"undo_reason" text,
	CONSTRAINT "driver_reimbursement_amount" CHECK ("driver_reimbursement"."amount" > 0),
	CONSTRAINT "driver_reimbursement_method_known" CHECK ("driver_reimbursement"."method" in ('ach', 'check', 'cash', 'card', 'other')),
	CONSTRAINT "driver_reimbursement_undo_whole" CHECK (("driver_reimbursement"."undone_at" is null) = ("driver_reimbursement"."undone_by" is null) and ("driver_reimbursement"."undone_at" is null) = ("driver_reimbursement"."undo_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "reimbursed_expense" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"reimbursement_id" uuid NOT NULL,
	"expense_id" uuid NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"live" boolean DEFAULT true NOT NULL,
	CONSTRAINT "reimbursed_expense_amount" CHECK ("reimbursed_expense"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "driver_reimbursement" ADD CONSTRAINT "driver_reimbursement_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_reimbursement" ADD CONSTRAINT "driver_reimbursement_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_reimbursement" ADD CONSTRAINT "driver_reimbursement_recorded_by_principal_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_reimbursement" ADD CONSTRAINT "driver_reimbursement_undone_by_principal_id_fk" FOREIGN KEY ("undone_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reimbursed_expense" ADD CONSTRAINT "reimbursed_expense_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reimbursed_expense" ADD CONSTRAINT "reimbursed_expense_reimbursement_id_driver_reimbursement_id_fk" FOREIGN KEY ("reimbursement_id") REFERENCES "public"."driver_reimbursement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reimbursed_expense" ADD CONSTRAINT "reimbursed_expense_expense_id_expense_id_fk" FOREIGN KEY ("expense_id") REFERENCES "public"."expense"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "driver_reimbursement_driver_idx" ON "driver_reimbursement" USING btree ("driver_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "reimbursed_expense_live" ON "reimbursed_expense" USING btree ("expense_id") WHERE "reimbursed_expense"."live";--> statement-breakpoint
CREATE INDEX "reimbursed_expense_expense_idx" ON "reimbursed_expense" USING btree ("expense_id");--> statement-breakpoint
CREATE INDEX "reimbursed_expense_payment_idx" ON "reimbursed_expense" USING btree ("reimbursement_id");--> statement-breakpoint
ALTER TABLE "driver_reimbursement" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "driver_reimbursement" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "driver_reimbursement" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "reimbursed_expense" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reimbursed_expense" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "reimbursed_expense" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
-- The ledger follows a payment recorded for the books like every other money
-- record (ledger_mark_dirty, migration 0068). One kept out of them marks nothing.
CREATE TRIGGER driver_reimbursement_ledger_dirty AFTER INSERT OR UPDATE OF undone_at ON "driver_reimbursement" FOR EACH ROW WHEN (NEW.in_books) EXECUTE FUNCTION ledger_mark_dirty('driver_reimbursement', 'id');
--> statement-breakpoint
-- A server of the version before knows nothing of these payments, so while an
-- upgrade runs, or after going back, its approval would pay the expense again.
-- This refuses the line. This version leaves such expenses out (workOut).
CREATE FUNCTION settlement_line_not_paid_outside() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF EXISTS (SELECT 1 FROM reimbursed_expense r WHERE r.expense_id = NEW.expense_id AND r.live) THEN
		RAISE EXCEPTION 'expense % was paid back outside a statement', NEW.expense_id USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER settlement_line_not_paid_outside BEFORE INSERT ON "settlement_line" FOR EACH ROW WHEN (NEW.expense_id IS NOT NULL) EXECUTE FUNCTION settlement_line_not_paid_outside();
