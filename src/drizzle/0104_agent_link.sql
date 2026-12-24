CREATE TABLE "agent_link" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"name" text NOT NULL,
	"sealed" text NOT NULL,
	"principal_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "agent_link_name_tenant_id_pk" PRIMARY KEY("name","tenant_id"),
	CONSTRAINT "agent_link_lifetime" CHECK ("agent_link"."expires_at" <= "agent_link"."created_at" + interval '16 minutes')
);
--> statement-breakpoint
ALTER TABLE "agent_link" ADD CONSTRAINT "agent_link_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_link" ADD CONSTRAINT "agent_link_principal_id_principal_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_link_principal" ON "agent_link" USING btree ("principal_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_link_expires" ON "agent_link" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "agent_link" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_link" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "agent_link" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));
