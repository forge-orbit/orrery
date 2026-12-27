CREATE TABLE "review_attempt_contexts" (
	"id" text PRIMARY KEY NOT NULL,
	"dispatch_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"review_visit_id" text NOT NULL,
	"requirements_revision_id" text NOT NULL,
	"discussion_cutoff_at" timestamp with time zone NOT NULL,
	"base_sha" text NOT NULL,
	"head_sha" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "review_attempt_contexts_sha_format" CHECK ("review_attempt_contexts"."base_sha" ~ '^[0-9a-f]{40}$' and "review_attempt_contexts"."head_sha" ~ '^[0-9a-f]{40}$')
);
--> statement-breakpoint
ALTER TABLE "dispatch_tokens" ADD COLUMN "role" text DEFAULT 'worker' NOT NULL;--> statement-breakpoint
ALTER TABLE "review_attempt_contexts" ADD CONSTRAINT "review_attempt_contexts_dispatch_id_runner_dispatches_id_fk" FOREIGN KEY ("dispatch_id") REFERENCES "public"."runner_dispatches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_attempt_contexts" ADD CONSTRAINT "review_attempt_contexts_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_attempt_contexts" ADD CONSTRAINT "review_attempt_contexts_review_visit_id_issue_review_visits_id_fk" FOREIGN KEY ("review_visit_id") REFERENCES "public"."issue_review_visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_attempt_contexts" ADD CONSTRAINT "review_attempt_contexts_requirements_revision_id_issue_requirements_revisions_id_fk" FOREIGN KEY ("requirements_revision_id") REFERENCES "public"."issue_requirements_revisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "one_review_attempt_context_per_dispatch" ON "review_attempt_contexts" USING btree ("dispatch_id");--> statement-breakpoint
CREATE INDEX "review_attempt_contexts_issue_created" ON "review_attempt_contexts" USING btree ("issue_id","created_at");--> statement-breakpoint
ALTER TABLE "dispatch_tokens" ADD CONSTRAINT "dispatch_tokens_role" CHECK ("dispatch_tokens"."role" in ('worker', 'reviewer', 'supervisor'));