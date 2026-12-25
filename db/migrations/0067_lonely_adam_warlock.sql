CREATE TABLE "human_notification_preferences" (
	"human_id" text PRIMARY KEY NOT NULL,
	"notify_on_question" boolean DEFAULT true NOT NULL,
	"notify_on_handoff" boolean DEFAULT true NOT NULL,
	"daily_digest_enabled" boolean DEFAULT false NOT NULL,
	"daily_digest_hour_utc" integer DEFAULT 8 NOT NULL,
	"last_digest_utc_date" date,
	"last_digest_sent_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "human_notification_preferences_daily_digest_hour_utc" CHECK ("human_notification_preferences"."daily_digest_hour_utc" between 0 and 23)
);
--> statement-breakpoint
ALTER TABLE "human_notification_preferences" ADD CONSTRAINT "human_notification_preferences_human_id_humans_id_fk" FOREIGN KEY ("human_id") REFERENCES "public"."humans"("id") ON DELETE cascade ON UPDATE no action;