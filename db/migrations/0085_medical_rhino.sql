CREATE TABLE "review_preflight_confirmations" (
	"id" text PRIMARY KEY NOT NULL,
	"preflight_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"review_visit_id" text NOT NULL,
	"requirements_revision_id" text NOT NULL,
	"runner_id" text NOT NULL,
	"confirmed_by_human_id" text NOT NULL,
	"base_commit" text NOT NULL,
	"head_commit" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "review_preflight_confirmations_commits_format" CHECK ("review_preflight_confirmations"."base_commit" ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' and "review_preflight_confirmations"."head_commit" ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' and "review_preflight_confirmations"."base_commit" <> "review_preflight_confirmations"."head_commit")
);
--> statement-breakpoint
CREATE TABLE "review_preflights" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"review_visit_id" text NOT NULL,
	"requirements_revision_id" text NOT NULL,
	"runner_id" text NOT NULL,
	"requested_by_human_id" text NOT NULL,
	"source" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"base_input" text NOT NULL,
	"head_input" text NOT NULL,
	"base_commit" text,
	"head_commit" text,
	"file_count" integer,
	"additions" integer,
	"deletions" integer,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"files_truncated" boolean DEFAULT false NOT NULL,
	"failure_reason" text,
	"failure_side" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "review_preflights_source" CHECK ("review_preflights"."source" in ('handoff', 'manual')),
	CONSTRAINT "review_preflights_state" CHECK ("review_preflights"."state" in ('pending', 'resolved', 'failed')),
	CONSTRAINT "review_preflights_failure_reason" CHECK ("review_preflights"."failure_reason" is null or "review_preflights"."failure_reason" in ('git_unavailable', 'invalid_target', 'target_not_found', 'target_not_a_commit', 'base_not_ancestor', 'empty_change', 'command_expired')),
	CONSTRAINT "review_preflights_failure_side" CHECK ("review_preflights"."failure_side" is null or ("review_preflights"."state" = 'failed' and "review_preflights"."failure_side" in ('base', 'head'))),
	CONSTRAINT "review_preflights_inputs_bounded" CHECK (char_length("review_preflights"."base_input") between 1 and 200 and char_length("review_preflights"."head_input") between 1 and 200),
	CONSTRAINT "review_preflights_commits_format" CHECK (("review_preflights"."base_commit" is null or "review_preflights"."base_commit" ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$') and ("review_preflights"."head_commit" is null or "review_preflights"."head_commit" ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$')),
	CONSTRAINT "review_preflights_files_valid" CHECK (jsonb_typeof("review_preflights"."files") = 'array' and jsonb_array_length("review_preflights"."files") <= 200),
	CONSTRAINT "review_preflights_shape" CHECK (("review_preflights"."state" = 'pending' and "review_preflights"."base_commit" is null and "review_preflights"."head_commit" is null and "review_preflights"."file_count" is null and "review_preflights"."additions" is null and "review_preflights"."deletions" is null and "review_preflights"."failure_reason" is null and "review_preflights"."failure_side" is null and "review_preflights"."files_truncated" = false and jsonb_array_length("review_preflights"."files") = 0 and "review_preflights"."resolved_at" is null)
        or ("review_preflights"."state" = 'resolved' and "review_preflights"."base_commit" is not null and "review_preflights"."head_commit" is not null and "review_preflights"."base_commit" <> "review_preflights"."head_commit" and "review_preflights"."file_count" is not null and "review_preflights"."file_count" > 0 and "review_preflights"."additions" is not null and "review_preflights"."additions" >= 0 and "review_preflights"."deletions" is not null and "review_preflights"."deletions" >= 0 and "review_preflights"."failure_reason" is null and "review_preflights"."failure_side" is null and "review_preflights"."resolved_at" is not null and "review_preflights"."files_truncated" = ("review_preflights"."file_count" > jsonb_array_length("review_preflights"."files")))
        or ("review_preflights"."state" = 'failed' and "review_preflights"."base_commit" is null and "review_preflights"."head_commit" is null and "review_preflights"."file_count" is null and "review_preflights"."additions" is null and "review_preflights"."deletions" is null and "review_preflights"."failure_reason" is not null and "review_preflights"."resolved_at" is not null and "review_preflights"."files_truncated" = false and jsonb_array_length("review_preflights"."files") = 0))
);
--> statement-breakpoint
ALTER TABLE "runner_commands" DROP CONSTRAINT "runner_commands_kind";--> statement-breakpoint
ALTER TABLE "runner_commands" DROP CONSTRAINT "runner_commands_dispatch_ids";--> statement-breakpoint
ALTER TABLE "review_preflight_confirmations" ADD CONSTRAINT "review_preflight_confirmations_preflight_id_review_preflights_id_fk" FOREIGN KEY ("preflight_id") REFERENCES "public"."review_preflights"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflight_confirmations" ADD CONSTRAINT "review_preflight_confirmations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflight_confirmations" ADD CONSTRAINT "review_preflight_confirmations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflight_confirmations" ADD CONSTRAINT "review_preflight_confirmations_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflight_confirmations" ADD CONSTRAINT "review_preflight_confirmations_review_visit_id_issue_review_visits_id_fk" FOREIGN KEY ("review_visit_id") REFERENCES "public"."issue_review_visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflight_confirmations" ADD CONSTRAINT "review_preflight_confirmations_requirements_revision_id_issue_requirements_revisions_id_fk" FOREIGN KEY ("requirements_revision_id") REFERENCES "public"."issue_requirements_revisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflight_confirmations" ADD CONSTRAINT "review_preflight_confirmations_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflight_confirmations" ADD CONSTRAINT "review_preflight_confirmations_confirmed_by_human_id_humans_id_fk" FOREIGN KEY ("confirmed_by_human_id") REFERENCES "public"."humans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflights" ADD CONSTRAINT "review_preflights_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflights" ADD CONSTRAINT "review_preflights_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflights" ADD CONSTRAINT "review_preflights_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflights" ADD CONSTRAINT "review_preflights_review_visit_id_issue_review_visits_id_fk" FOREIGN KEY ("review_visit_id") REFERENCES "public"."issue_review_visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflights" ADD CONSTRAINT "review_preflights_requirements_revision_id_issue_requirements_revisions_id_fk" FOREIGN KEY ("requirements_revision_id") REFERENCES "public"."issue_requirements_revisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflights" ADD CONSTRAINT "review_preflights_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_preflights" ADD CONSTRAINT "review_preflights_requested_by_human_id_humans_id_fk" FOREIGN KEY ("requested_by_human_id") REFERENCES "public"."humans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "one_review_preflight_confirmation_per_preflight" ON "review_preflight_confirmations" USING btree ("preflight_id");--> statement-breakpoint
CREATE INDEX "review_preflight_confirmations_issue_created" ON "review_preflight_confirmations" USING btree ("issue_id","created_at");--> statement-breakpoint
CREATE INDEX "review_preflight_confirmations_visit_created" ON "review_preflight_confirmations" USING btree ("review_visit_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "one_pending_review_preflight_per_issue_runner" ON "review_preflights" USING btree ("issue_id","runner_id") WHERE "review_preflights"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "review_preflights_issue_created" ON "review_preflights" USING btree ("issue_id","created_at");--> statement-breakpoint
CREATE INDEX "review_preflights_visit_created" ON "review_preflights" USING btree ("review_visit_id","created_at");--> statement-breakpoint
CREATE INDEX "review_preflights_runner_created" ON "review_preflights" USING btree ("runner_id","created_at");--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_resolve_review_target_payload" CHECK ("runner_commands"."kind" <> 'resolve_review_target' or (
        jsonb_typeof("runner_commands"."payload") = 'object'
        and jsonb_typeof("runner_commands"."payload" -> 'preflightId') = 'string'
        and char_length("runner_commands"."payload" ->> 'preflightId') between 1 and 200
        and jsonb_typeof("runner_commands"."payload" -> 'issueId') = 'string'
        and char_length("runner_commands"."payload" ->> 'issueId') between 1 and 200
        and jsonb_typeof("runner_commands"."payload" -> 'base') = 'string'
        and char_length("runner_commands"."payload" ->> 'base') between 1 and 200
        and jsonb_typeof("runner_commands"."payload" -> 'head') = 'string'
        and char_length("runner_commands"."payload" ->> 'head') between 1 and 200
      ));--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_kind" CHECK ("runner_commands"."kind" in ('dispatch', 'cancel', 'input_resolved', 'probe_model', 'probe_catalog', 'resolve_review_target'));--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_dispatch_ids" CHECK (("runner_commands"."kind" in ('dispatch', 'cancel', 'input_resolved') and "runner_commands"."dispatch_id" is not null and "runner_commands"."dispatch_attempt_id" is not null) or ("runner_commands"."kind" in ('probe_model', 'probe_catalog', 'resolve_review_target') and "runner_commands"."dispatch_id" is null and "runner_commands"."dispatch_attempt_id" is null));