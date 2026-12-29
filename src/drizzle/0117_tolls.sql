CREATE TABLE "toll_account" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"account_number" text,
	"timezone" text,
	"csv_format" jsonb,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "toll_charge" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"import_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"occurred_on" date NOT NULL,
	"occurred_at" timestamp with time zone,
	"entered_at" timestamp with time zone,
	"posted_on" date,
	"agency" text,
	"entry_plaza" text,
	"exit_plaza" text,
	"lane" text,
	"vehicle_class" text,
	"tag_number" text,
	"tag_key" text,
	"plate" text,
	"plate_state" text,
	"unit_number" text,
	"reference" text,
	"lat" double precision,
	"lng" double precision,
	"fingerprint" text NOT NULL,
	"truck_id" uuid,
	"trailer_id" uuid,
	"driver_id" uuid,
	"trip_id" uuid,
	"matched_by" text,
	"confirmed" boolean DEFAULT false NOT NULL,
	"flags" text[] DEFAULT '{}'::text[] NOT NULL,
	"review" text,
	"review_note" text,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"expense_id" uuid,
	"attached" boolean DEFAULT false NOT NULL,
	CONSTRAINT "toll_charge_kind_known" CHECK ("toll_charge"."kind" in ('toll', 'fee')),
	CONSTRAINT "toll_charge_match_known" CHECK ("toll_charge"."matched_by" in ('tag', 'plate', 'unit', 'person')),
	CONSTRAINT "toll_charge_flags_known" CHECK ("toll_charge"."flags" <@ array['duplicate', 'wrong_vehicle', 'truck_elsewhere', 'truck_parked', 'billed_by_plate']::text[]),
	CONSTRAINT "toll_charge_review_known" CHECK ("toll_charge"."review" in ('ok', 'disputed')),
	CONSTRAINT "toll_charge_amount" CHECK ("toll_charge"."amount" <> 0),
	CONSTRAINT "toll_charge_point" CHECK (("toll_charge"."lat" is null) = ("toll_charge"."lng" is null)),
	CONSTRAINT "toll_charge_review_whole" CHECK (("toll_charge"."review" is null) = ("toll_charge"."reviewed_by" is null) and ("toll_charge"."review" is null) = ("toll_charge"."reviewed_at" is null))
);
--> statement-breakpoint
CREATE TABLE "toll_import" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"name" text,
	"statement_number" text,
	"statement_on" date,
	"due_on" date,
	"amount_due" numeric(12, 2),
	"document_id" uuid,
	"total" numeric(14, 2) NOT NULL,
	"added" integer NOT NULL,
	"known" integer NOT NULL,
	"changed" integer NOT NULL,
	"differs" integer NOT NULL,
	"payments" integer NOT NULL,
	"changes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "toll_payment" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"import_id" uuid,
	"paid_on" date NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"reference" text,
	"note" text,
	"fingerprint" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "toll_payment_amount" CHECK ("toll_payment"."amount" <> 0)
);
--> statement-breakpoint
CREATE TABLE "toll_tag" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"number" text NOT NULL,
	"tag_key" text NOT NULL,
	"note" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "toll_tag_span" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"tag_id" uuid NOT NULL,
	"truck_id" uuid,
	"trailer_id" uuid,
	"from_at" timestamp with time zone,
	"until_at" timestamp with time zone,
	CONSTRAINT "toll_tag_span_one_unit" CHECK (("toll_tag_span"."truck_id" is null) <> ("toll_tag_span"."trailer_id" is null)),
	CONSTRAINT "toll_tag_span_order" CHECK ("toll_tag_span"."until_at" > "toll_tag_span"."from_at")
);
--> statement-breakpoint
ALTER TABLE "toll_account" ADD CONSTRAINT "toll_account_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_charge" ADD CONSTRAINT "toll_charge_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_import" ADD CONSTRAINT "toll_import_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_payment" ADD CONSTRAINT "toll_payment_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_tag" ADD CONSTRAINT "toll_tag_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_tag_span" ADD CONSTRAINT "toll_tag_span_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_account" ADD CONSTRAINT "toll_account_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_charge" ADD CONSTRAINT "toll_charge_account_id_toll_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."toll_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_charge" ADD CONSTRAINT "toll_charge_import_id_toll_import_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."toll_import"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_charge" ADD CONSTRAINT "toll_charge_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_charge" ADD CONSTRAINT "toll_charge_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_charge" ADD CONSTRAINT "toll_charge_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_charge" ADD CONSTRAINT "toll_charge_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_charge" ADD CONSTRAINT "toll_charge_reviewed_by_principal_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_charge" ADD CONSTRAINT "toll_charge_expense_id_expense_id_fk" FOREIGN KEY ("expense_id") REFERENCES "public"."expense"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_import" ADD CONSTRAINT "toll_import_account_id_toll_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."toll_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_import" ADD CONSTRAINT "toll_import_document_id_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."document"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_import" ADD CONSTRAINT "toll_import_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_payment" ADD CONSTRAINT "toll_payment_account_id_toll_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."toll_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_payment" ADD CONSTRAINT "toll_payment_import_id_toll_import_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."toll_import"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_payment" ADD CONSTRAINT "toll_payment_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_tag" ADD CONSTRAINT "toll_tag_account_id_toll_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."toll_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_tag" ADD CONSTRAINT "toll_tag_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_tag_span" ADD CONSTRAINT "toll_tag_span_tag_id_toll_tag_id_fk" FOREIGN KEY ("tag_id") REFERENCES "public"."toll_tag"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_tag_span" ADD CONSTRAINT "toll_tag_span_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toll_tag_span" ADD CONSTRAINT "toll_tag_span_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "toll_account_name_unique" ON "toll_account" USING btree (tenant_id,lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "toll_charge_once" ON "toll_charge" USING btree ("account_id","fingerprint");--> statement-breakpoint
CREATE INDEX "toll_charge_day_idx" ON "toll_charge" USING btree (tenant_id,"occurred_on","id");--> statement-breakpoint
CREATE INDEX "toll_charge_import_idx" ON "toll_charge" USING btree ("import_id");--> statement-breakpoint
CREATE INDEX "toll_charge_tag_idx" ON "toll_charge" USING btree ("tag_key");--> statement-breakpoint
CREATE INDEX "toll_charge_truck_idx" ON "toll_charge" USING btree ("truck_id","occurred_on");--> statement-breakpoint
CREATE INDEX "toll_charge_trailer_idx" ON "toll_charge" USING btree ("trailer_id") WHERE "toll_charge"."trailer_id" is not null;--> statement-breakpoint
CREATE INDEX "toll_charge_trip_idx" ON "toll_charge" USING btree ("trip_id") WHERE "toll_charge"."trip_id" is not null;--> statement-breakpoint
CREATE INDEX "toll_charge_driver_idx" ON "toll_charge" USING btree ("driver_id") WHERE "toll_charge"."driver_id" is not null;--> statement-breakpoint
CREATE INDEX "toll_charge_expense_idx" ON "toll_charge" USING btree ("expense_id") WHERE "toll_charge"."expense_id" is not null;--> statement-breakpoint
CREATE INDEX "toll_import_account_idx" ON "toll_import" USING btree ("account_id","id");--> statement-breakpoint
CREATE INDEX "toll_import_document_idx" ON "toll_import" USING btree ("document_id") WHERE "toll_import"."document_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "toll_payment_once" ON "toll_payment" USING btree ("account_id","fingerprint");--> statement-breakpoint
CREATE INDEX "toll_payment_import_idx" ON "toll_payment" USING btree ("import_id") WHERE "toll_payment"."import_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "toll_tag_key_unique" ON "toll_tag" USING btree (tenant_id,"tag_key");--> statement-breakpoint
CREATE INDEX "toll_tag_account_idx" ON "toll_tag" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "toll_tag_span_tag_idx" ON "toll_tag_span" USING btree ("tag_id");--> statement-breakpoint
ALTER TABLE "toll_account" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "toll_account" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "toll_account" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "toll_charge" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "toll_charge" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "toll_charge" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "toll_import" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "toll_import" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "toll_import" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "toll_payment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "toll_payment" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "toll_payment" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "toll_tag" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "toll_tag" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "toll_tag" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "toll_tag_span" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "toll_tag_span" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "toll_tag_span" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));
