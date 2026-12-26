CREATE TABLE "agent_api_key_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"key_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"transport" text NOT NULL,
	"operation" text NOT NULL,
	"kind" text NOT NULL,
	"status_code" integer NOT NULL,
	"error_code" text,
	"duration_ms" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_api_key_requests_transport" CHECK ("agent_api_key_requests"."transport" in ('mcp', 'rest')),
	CONSTRAINT "agent_api_key_requests_kind" CHECK ("agent_api_key_requests"."kind" in ('read', 'write')),
	CONSTRAINT "agent_api_key_requests_status_code" CHECK ("agent_api_key_requests"."status_code" between 100 and 599),
	CONSTRAINT "agent_api_key_requests_duration_ms" CHECK ("agent_api_key_requests"."duration_ms" >= 0)
);
--> statement-breakpoint
ALTER TABLE "agent_api_key_requests" ADD CONSTRAINT "agent_api_key_requests_key_id_agent_api_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."agent_api_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_api_key_requests" ADD CONSTRAINT "agent_api_key_requests_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_api_key_requests" ADD CONSTRAINT "agent_api_key_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_api_key_requests_key_created" ON "agent_api_key_requests" USING btree ("key_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "agent_api_key_requests_created" ON "agent_api_key_requests" USING btree ("created_at");