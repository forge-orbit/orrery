CREATE TABLE "fix_commit_confirmations" (
	"id" text PRIMARY KEY NOT NULL,
	"preflight_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"review_visit_id" text NOT NULL,
	"requirements_revision_id" text NOT NULL,
	"expected_review_dispatch_id" text,
	"expected_review_attempt_id" text,
	"runner_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"harness" text,
	"model" text,
	"effort" text,
	"confirmed_by_human_id" text NOT NULL,
	"resolved_commit" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fix_commit_confirmations_expected_review_pair" CHECK (("fix_commit_confirmations"."expected_review_dispatch_id" is null) = ("fix_commit_confirmations"."expected_review_attempt_id" is null)),
	CONSTRAINT "fix_commit_confirmations_execution_bounds" CHECK (("fix_commit_confirmations"."harness" is null or char_length("fix_commit_confirmations"."harness") between 1 and 64)
        and ("fix_commit_confirmations"."model" is null or char_length("fix_commit_confirmations"."model") between 1 and 200)
        and ("fix_commit_confirmations"."effort" is null or char_length("fix_commit_confirmations"."effort") between 1 and 64)),
	CONSTRAINT "fix_commit_confirmations_commit_format" CHECK ("fix_commit_confirmations"."resolved_commit" ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$')
);
--> statement-breakpoint
CREATE TABLE "fix_commit_preflights" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"review_visit_id" text NOT NULL,
	"requirements_revision_id" text NOT NULL,
	"expected_review_dispatch_id" text,
	"expected_review_attempt_id" text,
	"runner_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"harness" text,
	"model" text,
	"effort" text,
	"requested_by_human_id" text NOT NULL,
	"source" text NOT NULL,
	"source_report_id" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"revision_input" text NOT NULL,
	"resolved_commit" text,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "fix_commit_preflights_source" CHECK ("fix_commit_preflights"."source" in ('handoff', 'report', 'manual')),
	CONSTRAINT "fix_commit_preflights_source_report" CHECK (("fix_commit_preflights"."source" = 'report' and "fix_commit_preflights"."source_report_id" is not null) or ("fix_commit_preflights"."source" in ('handoff', 'manual') and "fix_commit_preflights"."source_report_id" is null)),
	CONSTRAINT "fix_commit_preflights_state" CHECK ("fix_commit_preflights"."state" in ('pending', 'resolved', 'failed')),
	CONSTRAINT "fix_commit_preflights_failure_reason" CHECK ("fix_commit_preflights"."failure_reason" is null or "fix_commit_preflights"."failure_reason" in ('git_unavailable', 'invalid_target', 'target_not_found', 'target_not_a_commit', 'command_expired')),
	CONSTRAINT "fix_commit_preflights_expected_review_pair" CHECK (("fix_commit_preflights"."expected_review_dispatch_id" is null) = ("fix_commit_preflights"."expected_review_attempt_id" is null)),
	CONSTRAINT "fix_commit_preflights_execution_bounds" CHECK (("fix_commit_preflights"."harness" is null or char_length("fix_commit_preflights"."harness") between 1 and 64)
        and ("fix_commit_preflights"."model" is null or char_length("fix_commit_preflights"."model") between 1 and 200)
        and ("fix_commit_preflights"."effort" is null or char_length("fix_commit_preflights"."effort") between 1 and 64)),
	CONSTRAINT "fix_commit_preflights_input_bounded" CHECK (char_length("fix_commit_preflights"."revision_input") between 1 and 200),
	CONSTRAINT "fix_commit_preflights_commit_format" CHECK ("fix_commit_preflights"."resolved_commit" is null or "fix_commit_preflights"."resolved_commit" ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$'),
	CONSTRAINT "fix_commit_preflights_shape" CHECK (("fix_commit_preflights"."state" = 'pending' and "fix_commit_preflights"."resolved_commit" is null and "fix_commit_preflights"."failure_reason" is null and "fix_commit_preflights"."resolved_at" is null)
        or ("fix_commit_preflights"."state" = 'resolved' and "fix_commit_preflights"."resolved_commit" is not null and "fix_commit_preflights"."failure_reason" is null and "fix_commit_preflights"."resolved_at" is not null)
        or ("fix_commit_preflights"."state" = 'failed' and "fix_commit_preflights"."resolved_commit" is null and "fix_commit_preflights"."failure_reason" is not null and "fix_commit_preflights"."resolved_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "runner_commands" DROP CONSTRAINT "runner_commands_kind";--> statement-breakpoint
ALTER TABLE "fix_commit_confirmations" ADD CONSTRAINT "fix_commit_confirmations_preflight_id_fix_commit_preflights_id_fk" FOREIGN KEY ("preflight_id") REFERENCES "public"."fix_commit_preflights"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_confirmations" ADD CONSTRAINT "fix_commit_confirmations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_confirmations" ADD CONSTRAINT "fix_commit_confirmations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_confirmations" ADD CONSTRAINT "fix_commit_confirmations_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_confirmations" ADD CONSTRAINT "fix_commit_confirmations_review_visit_id_issue_review_visits_id_fk" FOREIGN KEY ("review_visit_id") REFERENCES "public"."issue_review_visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_confirmations" ADD CONSTRAINT "fix_commit_confirmations_requirements_revision_id_issue_requirements_revisions_id_fk" FOREIGN KEY ("requirements_revision_id") REFERENCES "public"."issue_requirements_revisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_confirmations" ADD CONSTRAINT "fix_commit_confirmations_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_confirmations" ADD CONSTRAINT "fix_commit_confirmations_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_confirmations" ADD CONSTRAINT "fix_commit_confirmations_confirmed_by_human_id_humans_id_fk" FOREIGN KEY ("confirmed_by_human_id") REFERENCES "public"."humans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_preflights" ADD CONSTRAINT "fix_commit_preflights_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_preflights" ADD CONSTRAINT "fix_commit_preflights_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_preflights" ADD CONSTRAINT "fix_commit_preflights_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_preflights" ADD CONSTRAINT "fix_commit_preflights_review_visit_id_issue_review_visits_id_fk" FOREIGN KEY ("review_visit_id") REFERENCES "public"."issue_review_visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_preflights" ADD CONSTRAINT "fix_commit_preflights_requirements_revision_id_issue_requirements_revisions_id_fk" FOREIGN KEY ("requirements_revision_id") REFERENCES "public"."issue_requirements_revisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_preflights" ADD CONSTRAINT "fix_commit_preflights_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_preflights" ADD CONSTRAINT "fix_commit_preflights_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_preflights" ADD CONSTRAINT "fix_commit_preflights_requested_by_human_id_humans_id_fk" FOREIGN KEY ("requested_by_human_id") REFERENCES "public"."humans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_commit_preflights" ADD CONSTRAINT "fix_commit_preflights_source_report_id_review_reports_id_fk" FOREIGN KEY ("source_report_id") REFERENCES "public"."review_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "one_fix_commit_confirmation_per_preflight" ON "fix_commit_confirmations" USING btree ("preflight_id");--> statement-breakpoint
CREATE INDEX "fix_commit_confirmations_issue_created" ON "fix_commit_confirmations" USING btree ("issue_id","created_at");--> statement-breakpoint
CREATE INDEX "fix_commit_confirmations_visit_created" ON "fix_commit_confirmations" USING btree ("review_visit_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "one_pending_fix_commit_preflight_per_issue_runner" ON "fix_commit_preflights" USING btree ("issue_id","runner_id") WHERE "fix_commit_preflights"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "fix_commit_preflights_issue_created" ON "fix_commit_preflights" USING btree ("issue_id","created_at");--> statement-breakpoint
CREATE INDEX "fix_commit_preflights_visit_created" ON "fix_commit_preflights" USING btree ("review_visit_id","created_at");--> statement-breakpoint
CREATE INDEX "fix_commit_preflights_runner_created" ON "fix_commit_preflights" USING btree ("runner_id","created_at");--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_kind" CHECK ("runner_commands"."kind" in ('dispatch', 'cancel', 'input_resolved', 'probe_model', 'probe_catalog', 'resolve_review_target', 'resolve_fix_commit'));