ALTER TABLE "workspaces" ADD COLUMN "default_harness" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "default_effort" text;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "question_deadline_minutes" integer DEFAULT 60 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_default_harness_valid" CHECK ("workspaces"."default_harness" is null or char_length("workspaces"."default_harness") between 1 and 64);--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_default_effort_valid" CHECK ("workspaces"."default_effort" is null or char_length("workspaces"."default_effort") between 1 and 64);--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_question_deadline_minutes_valid" CHECK ("workspaces"."question_deadline_minutes" between 5 and 10080);