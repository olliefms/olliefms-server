CREATE TABLE "facility" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"address" text NOT NULL,
	"lat" double precision,
	"lng" double precision,
	"timezone" text,
	"notes" text,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"contacts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "facility_coordinates_paired" CHECK (("facility"."lat" is null) = ("facility"."lng" is null)),
	CONSTRAINT "facility_lat_range" CHECK ("facility"."lat" between -90 and 90),
	CONSTRAINT "facility_lng_range" CHECK ("facility"."lng" between -180 and 180),
	CONSTRAINT "facility_contacts_array" CHECK (jsonb_typeof("facility"."contacts") = 'array')
);
--> statement-breakpoint
CREATE TABLE "terminal" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"address" text,
	"timezone" text,
	"notes" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "terminal_default_not_archived" CHECK (not ("terminal"."is_default" and "terminal"."archived_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "facility" ADD CONSTRAINT "facility_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "terminal" ADD CONSTRAINT "terminal_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "facility_tags_idx" ON "facility" USING gin ("tags");--> statement-breakpoint
CREATE UNIQUE INDEX "terminal_name_unique" ON "terminal" USING btree (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "terminal_one_default" ON "terminal" USING btree ("is_default") WHERE "terminal"."is_default";