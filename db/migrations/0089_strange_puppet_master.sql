CREATE TABLE "review_attempt_terminations" (
	"id" text PRIMARY KEY NOT NULL,
	"dispatch_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"work_session_id" text,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "review_attempt_terminations_reason" CHECK ("review_attempt_terminations"."reason" in ('failed', 'cancelled', 'expired'))
);
--> statement-breakpoint
CREATE TABLE "review_check_reports" (
	"id" text PRIMARY KEY NOT NULL,
	"dispatch_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"work_session_id" text NOT NULL,
	"runner_id" text NOT NULL,
	"checks" jsonb NOT NULL,
	"reported_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "review_check_reports_checks_shape" CHECK (jsonb_typeof("review_check_reports"."checks") = 'array' and jsonb_array_length("review_check_reports"."checks") <= 32)
);
--> statement-breakpoint
CREATE TABLE "review_reports" (
	"id" text PRIMARY KEY NOT NULL,
	"issue_id" text NOT NULL,
	"dispatch_id" text NOT NULL,
	"work_session_id" text NOT NULL,
	"review_visit_id" text NOT NULL,
	"requirements_revision_id" text NOT NULL,
	"requirements_revision" integer NOT NULL,
	"requirements_title" text NOT NULL,
	"requirements_body" text NOT NULL,
	"discussion_cutoff_at" timestamp with time zone NOT NULL,
	"base_sha" text NOT NULL,
	"head_sha" text NOT NULL,
	"mode" text NOT NULL,
	"recommendation" text NOT NULL,
	"summary" text NOT NULL,
	"limitations" jsonb NOT NULL,
	"findings" jsonb NOT NULL,
	"observed_checks" jsonb NOT NULL,
	"runner_checks_reported" boolean DEFAULT false NOT NULL,
	"reviewer_agent_id" text NOT NULL,
	"reviewer_agent_name" text NOT NULL,
	"reviewer_harness" text,
	"reviewer_model" text,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "review_reports_sha_format" CHECK ("review_reports"."base_sha" ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' and "review_reports"."head_sha" ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$'),
	CONSTRAINT "review_reports_mode" CHECK ("review_reports"."mode" in ('inspect', 'verify')),
	CONSTRAINT "review_reports_recommendation" CHECK ("review_reports"."recommendation" in ('recommend_approval', 'request_changes', 'inconclusive')),
	CONSTRAINT "review_reports_summary_length" CHECK (char_length("review_reports"."summary") between 1 and 8000),
	CONSTRAINT "review_reports_requirements_revision_positive" CHECK ("review_reports"."requirements_revision" > 0),
	CONSTRAINT "review_reports_limitations_shape" CHECK (jsonb_typeof("review_reports"."limitations") = 'array' and jsonb_array_length("review_reports"."limitations") <= 20),
	CONSTRAINT "review_reports_findings_shape" CHECK (jsonb_typeof("review_reports"."findings") = 'array' and jsonb_array_length("review_reports"."findings") <= 50),
	CONSTRAINT "review_reports_observed_checks_shape" CHECK (jsonb_typeof("review_reports"."observed_checks") = 'array' and jsonb_array_length("review_reports"."observed_checks") <= 32),
	CONSTRAINT "review_reports_request_changes_has_finding" CHECK ("review_reports"."recommendation" <> 'request_changes' or jsonb_array_length("review_reports"."findings") > 0),
	CONSTRAINT "review_reports_inconclusive_has_limitation" CHECK ("review_reports"."recommendation" <> 'inconclusive' or jsonb_array_length("review_reports"."limitations") > 0),
	CONSTRAINT "review_reports_approval_no_blocker" CHECK ("review_reports"."recommendation" <> 'recommend_approval' or not jsonb_path_exists("review_reports"."findings", '$[*] ? (@.severity == "blocker")'))
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind";--> statement-breakpoint
ALTER TABLE "project_activity" DROP CONSTRAINT "project_activity_type";--> statement-breakpoint
ALTER TABLE "project_activity" DROP CONSTRAINT "project_activity_target_matches_type";--> statement-breakpoint
ALTER TABLE "webhook_deliveries" DROP CONSTRAINT "webhook_deliveries_event";--> statement-breakpoint
ALTER TABLE "webhooks" DROP CONSTRAINT "webhooks_events_valid";--> statement-breakpoint
ALTER TABLE "review_attempt_contexts" ADD COLUMN "mode" text DEFAULT 'inspect' NOT NULL;--> statement-breakpoint
ALTER TABLE "review_attempt_terminations" ADD CONSTRAINT "review_attempt_terminations_dispatch_id_runner_dispatches_id_fk" FOREIGN KEY ("dispatch_id") REFERENCES "public"."runner_dispatches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_attempt_terminations" ADD CONSTRAINT "review_attempt_terminations_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_attempt_terminations" ADD CONSTRAINT "review_attempt_terminations_work_session_id_work_sessions_id_fk" FOREIGN KEY ("work_session_id") REFERENCES "public"."work_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_check_reports" ADD CONSTRAINT "review_check_reports_dispatch_id_runner_dispatches_id_fk" FOREIGN KEY ("dispatch_id") REFERENCES "public"."runner_dispatches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_check_reports" ADD CONSTRAINT "review_check_reports_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_check_reports" ADD CONSTRAINT "review_check_reports_work_session_id_work_sessions_id_fk" FOREIGN KEY ("work_session_id") REFERENCES "public"."work_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_check_reports" ADD CONSTRAINT "review_check_reports_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_dispatch_id_runner_dispatches_id_fk" FOREIGN KEY ("dispatch_id") REFERENCES "public"."runner_dispatches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_work_session_id_work_sessions_id_fk" FOREIGN KEY ("work_session_id") REFERENCES "public"."work_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_review_visit_id_issue_review_visits_id_fk" FOREIGN KEY ("review_visit_id") REFERENCES "public"."issue_review_visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_requirements_revision_id_issue_requirements_revisions_id_fk" FOREIGN KEY ("requirements_revision_id") REFERENCES "public"."issue_requirements_revisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "one_review_termination_per_dispatch" ON "review_attempt_terminations" USING btree ("dispatch_id");--> statement-breakpoint
CREATE INDEX "review_attempt_terminations_issue_created" ON "review_attempt_terminations" USING btree ("issue_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "one_review_check_report_per_dispatch" ON "review_check_reports" USING btree ("dispatch_id");--> statement-breakpoint
CREATE INDEX "review_check_reports_issue_reported" ON "review_check_reports" USING btree ("issue_id","reported_at");--> statement-breakpoint
CREATE UNIQUE INDEX "one_review_report_per_session" ON "review_reports" USING btree ("work_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "one_review_report_per_dispatch" ON "review_reports" USING btree ("dispatch_id");--> statement-breakpoint
CREATE INDEX "review_reports_issue_submitted" ON "review_reports" USING btree ("issue_id","submitted_at");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind" CHECK ("notifications"."kind" in ('handoff', 'needs_input', 'session_expired', 'issue_mentioned', 'review_result'));--> statement-breakpoint
ALTER TABLE "project_activity" ADD CONSTRAINT "project_activity_type" CHECK ("project_activity"."type" in ('project_created', 'project_renamed', 'project_fallback_policy_changed', 'project_deleted', 'project_restored', 'issue_created', 'issue_edited', 'issue_commented', 'issue_review_handoff', 'issue_review_report', 'issue_review_failed', 'issue_review_cancelled', 'issue_review_expired', 'issue_closed', 'issue_reopened', 'issue_dependency_added', 'issue_dependency_removed', 'issue_link_added', 'issue_link_removed', 'issue_question_asked', 'issue_question_answered', 'issue_question_paused', 'issue_question_fallback_used', 'issue_question_follow_up', 'issue_fallback_policy_override_changed', 'issue_stop_requested', 'issue_session_expired', 'project_label_created', 'project_label_edited', 'project_label_deleted', 'issue_label_added', 'issue_label_removed', 'issue_parent_changed', 'issue_deleted', 'issue_restored', 'knowledge_created', 'knowledge_edited', 'knowledge_deleted', 'knowledge_restored'));--> statement-breakpoint
ALTER TABLE "project_activity" ADD CONSTRAINT "project_activity_target_matches_type" CHECK ((
        ("project_activity"."type" in ('project_created', 'project_renamed', 'project_fallback_policy_changed', 'project_deleted', 'project_restored', 'project_label_created', 'project_label_edited', 'project_label_deleted') and "project_activity"."issue_id" is null and "project_activity"."knowledge_entry_id" is null)
        or ("project_activity"."type" in ('issue_created', 'issue_edited', 'issue_commented', 'issue_review_handoff', 'issue_review_report', 'issue_review_failed', 'issue_review_cancelled', 'issue_review_expired', 'issue_closed', 'issue_reopened', 'issue_dependency_added', 'issue_dependency_removed', 'issue_link_added', 'issue_link_removed', 'issue_question_asked', 'issue_question_answered', 'issue_question_paused', 'issue_question_fallback_used', 'issue_question_follow_up', 'issue_fallback_policy_override_changed', 'issue_stop_requested', 'issue_session_expired', 'issue_label_added', 'issue_label_removed', 'issue_parent_changed', 'issue_deleted', 'issue_restored') and "project_activity"."issue_id" is not null and "project_activity"."knowledge_entry_id" is null)
        or ("project_activity"."type" in ('knowledge_created', 'knowledge_edited', 'knowledge_deleted', 'knowledge_restored') and "project_activity"."issue_id" is null and "project_activity"."knowledge_entry_id" is not null)
      ));--> statement-breakpoint
ALTER TABLE "review_attempt_contexts" ADD CONSTRAINT "review_attempt_contexts_mode" CHECK ("review_attempt_contexts"."mode" in ('inspect', 'verify'));--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_event" CHECK ("webhook_deliveries"."event" in ('project_created', 'project_renamed', 'project_fallback_policy_changed', 'project_deleted', 'project_restored', 'issue_created', 'issue_edited', 'issue_commented', 'issue_review_handoff', 'issue_review_report', 'issue_review_failed', 'issue_review_cancelled', 'issue_review_expired', 'issue_closed', 'issue_reopened', 'issue_dependency_added', 'issue_dependency_removed', 'issue_link_added', 'issue_link_removed', 'issue_question_asked', 'issue_question_answered', 'issue_question_paused', 'issue_question_fallback_used', 'issue_question_follow_up', 'issue_fallback_policy_override_changed', 'issue_stop_requested', 'issue_session_expired', 'project_label_created', 'project_label_edited', 'project_label_deleted', 'issue_label_added', 'issue_label_removed', 'issue_parent_changed', 'issue_deleted', 'issue_restored', 'knowledge_created', 'knowledge_edited', 'knowledge_deleted', 'knowledge_restored', 'webhook.test'));--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_events_valid" CHECK ("webhooks"."events" <@ array['project_created', 'project_renamed', 'project_fallback_policy_changed', 'project_deleted', 'project_restored', 'issue_created', 'issue_edited', 'issue_commented', 'issue_review_handoff', 'issue_review_report', 'issue_review_failed', 'issue_review_cancelled', 'issue_review_expired', 'issue_closed', 'issue_reopened', 'issue_dependency_added', 'issue_dependency_removed', 'issue_link_added', 'issue_link_removed', 'issue_question_asked', 'issue_question_answered', 'issue_question_paused', 'issue_question_fallback_used', 'issue_question_follow_up', 'issue_fallback_policy_override_changed', 'issue_stop_requested', 'issue_session_expired', 'project_label_created', 'project_label_edited', 'project_label_deleted', 'issue_label_added', 'issue_label_removed', 'issue_parent_changed', 'issue_deleted', 'issue_restored', 'knowledge_created', 'knowledge_edited', 'knowledge_deleted', 'knowledge_restored']::text[]);