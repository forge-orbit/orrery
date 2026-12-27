CREATE TABLE "issue_requirements_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"issue_id" text NOT NULL,
	"revision" integer NOT NULL,
	"title" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"created_by_human_id" text,
	"created_by_agent_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_requirements_revisions_number_positive" CHECK ("issue_requirements_revisions"."revision" > 0),
	CONSTRAINT "issue_requirements_revisions_not_both_authors" CHECK (not ("issue_requirements_revisions"."created_by_human_id" is not null and "issue_requirements_revisions"."created_by_agent_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "issue_review_visits" (
	"id" text PRIMARY KEY NOT NULL,
	"issue_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"requirements_revision_id" text NOT NULL,
	"source" text NOT NULL,
	"entered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"discussion_boundary_at" timestamp with time zone NOT NULL,
	"exited_at" timestamp with time zone,
	"exit_reason" text,
	CONSTRAINT "issue_review_visits_sequence_positive" CHECK ("issue_review_visits"."sequence" > 0),
	CONSTRAINT "issue_review_visits_source" CHECK ("issue_review_visits"."source" in ('handoff', 'manual', 'backfill')),
	CONSTRAINT "issue_review_visits_exit_reason" CHECK ("issue_review_visits"."exit_reason" is null or "issue_review_visits"."exit_reason" in ('accepted', 'sent_back', 'moved')),
	CONSTRAINT "issue_review_visits_exit_pair" CHECK (("issue_review_visits"."exited_at" is null) = ("issue_review_visits"."exit_reason" is null)),
	CONSTRAINT "issue_review_visits_exit_after_entry" CHECK ("issue_review_visits"."exited_at" is null or "issue_review_visits"."exited_at" >= "issue_review_visits"."entered_at")
);
--> statement-breakpoint
ALTER TABLE "issue_requirements_revisions" ADD CONSTRAINT "issue_requirements_revisions_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_requirements_revisions" ADD CONSTRAINT "issue_requirements_revisions_created_by_human_id_humans_id_fk" FOREIGN KEY ("created_by_human_id") REFERENCES "public"."humans"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_requirements_revisions" ADD CONSTRAINT "issue_requirements_revisions_created_by_agent_id_agents_id_fk" FOREIGN KEY ("created_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_review_visits" ADD CONSTRAINT "issue_review_visits_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_review_visits" ADD CONSTRAINT "issue_review_visits_requirements_revision_id_issue_requirements_revisions_id_fk" FOREIGN KEY ("requirements_revision_id") REFERENCES "public"."issue_requirements_revisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "one_requirements_revision_per_issue_and_number" ON "issue_requirements_revisions" USING btree ("issue_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "one_review_visit_number_per_issue" ON "issue_review_visits" USING btree ("issue_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "one_open_review_visit_per_issue" ON "issue_review_visits" USING btree ("issue_id") WHERE "issue_review_visits"."exited_at" is null;--> statement-breakpoint
CREATE INDEX "issue_review_visits_issue_entered" ON "issue_review_visits" USING btree ("issue_id","entered_at");