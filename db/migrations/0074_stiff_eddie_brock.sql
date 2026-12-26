CREATE TABLE "agent_api_key_rate_windows" (
	"key_id" text NOT NULL,
	"lane" text NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	"request_count" integer NOT NULL,
	"last_throttled_at" timestamp with time zone,
	CONSTRAINT "agent_api_key_rate_windows_key_id_lane_pk" PRIMARY KEY("key_id","lane"),
	CONSTRAINT "agent_api_key_rate_windows_lane" CHECK ("agent_api_key_rate_windows"."lane" in ('general', 'session_safety')),
	CONSTRAINT "agent_api_key_rate_windows_request_count" CHECK ("agent_api_key_rate_windows"."request_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "agent_api_key_rate_windows" ADD CONSTRAINT "agent_api_key_rate_windows_key_id_agent_api_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."agent_api_keys"("id") ON DELETE cascade ON UPDATE no action;