CREATE TABLE "issue_review_handoffs" (
	"id" text PRIMARY KEY NOT NULL,
	"visit_id" text NOT NULL,
	"source_dispatch_id" text,
	"source_runner_id" text,
	"source_runner_name" text,
	"source_runner_owner_human_id" text,
	"state" text NOT NULL,
	"reason" text,
	"base_commit" text,
	"head_commit" text,
	"branch_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_review_handoffs_state" CHECK ("issue_review_handoffs"."state" in ('captured', 'awaiting_commit', 'manual')),
	CONSTRAINT "issue_review_handoffs_reason" CHECK ("issue_review_handoffs"."reason" is null or "issue_review_handoffs"."reason" in ('capture_failed', 'no_commit', 'session_ended')),
	CONSTRAINT "issue_review_handoffs_commits_format" CHECK (("issue_review_handoffs"."base_commit" is null or "issue_review_handoffs"."base_commit" ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$') and ("issue_review_handoffs"."head_commit" is null or "issue_review_handoffs"."head_commit" ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$')),
	CONSTRAINT "issue_review_handoffs_shape" CHECK (("issue_review_handoffs"."state" = 'captured' and "issue_review_handoffs"."base_commit" is not null and "issue_review_handoffs"."head_commit" is not null and "issue_review_handoffs"."base_commit" <> "issue_review_handoffs"."head_commit" and "issue_review_handoffs"."reason" is null) or ("issue_review_handoffs"."state" = 'awaiting_commit' and "issue_review_handoffs"."base_commit" is not null and "issue_review_handoffs"."head_commit" is null and "issue_review_handoffs"."reason" is null) or ("issue_review_handoffs"."state" = 'manual' and "issue_review_handoffs"."base_commit" is null and "issue_review_handoffs"."head_commit" is null and "issue_review_handoffs"."reason" is not null))
);
--> statement-breakpoint
ALTER TABLE "issue_review_handoffs" ADD CONSTRAINT "issue_review_handoffs_visit_id_issue_review_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."issue_review_visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_review_handoffs" ADD CONSTRAINT "issue_review_handoffs_source_dispatch_id_runner_dispatches_id_fk" FOREIGN KEY ("source_dispatch_id") REFERENCES "public"."runner_dispatches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_review_handoffs" ADD CONSTRAINT "issue_review_handoffs_source_runner_id_runners_id_fk" FOREIGN KEY ("source_runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_review_handoffs" ADD CONSTRAINT "issue_review_handoffs_source_runner_owner_human_id_humans_id_fk" FOREIGN KEY ("source_runner_owner_human_id") REFERENCES "public"."humans"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "one_review_handoff_per_visit" ON "issue_review_handoffs" USING btree ("visit_id");--> statement-breakpoint
CREATE INDEX "issue_review_handoffs_runner_created" ON "issue_review_handoffs" USING btree ("source_runner_id","created_at");