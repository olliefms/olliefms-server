ALTER TABLE "expense" ADD COLUMN "resubmitted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "resubmitted_by" uuid;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "resubmit_note" text;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "rejection_note" text;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "reviewed_before" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_resubmitted_by_principal_id_fk" FOREIGN KEY ("resubmitted_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_resubmission_whole" CHECK (("expense"."resubmitted_at" is null) = ("expense"."resubmitted_by" is null)
        and ("expense"."resubmitted_at" is not null or ("expense"."resubmit_note" is null and "expense"."rejection_note" is null)));