ALTER TABLE "runner_dispatches" ADD COLUMN "purpose" text DEFAULT 'implementation' NOT NULL;--> statement-breakpoint
ALTER TABLE "work_sessions" ADD COLUMN "purpose" text DEFAULT 'implementation' NOT NULL;--> statement-breakpoint
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_id_purpose" UNIQUE("id","purpose");--> statement-breakpoint
ALTER TABLE "runner_dispatches" ADD CONSTRAINT "runner_dispatches_work_session_purpose" FOREIGN KEY ("work_session_id","purpose") REFERENCES "public"."work_sessions"("id","purpose") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_dispatches" ADD CONSTRAINT "runner_dispatches_purpose" CHECK ("runner_dispatches"."purpose" in ('implementation', 'review'));--> statement-breakpoint
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_purpose" CHECK ("work_sessions"."purpose" in ('implementation', 'review'));