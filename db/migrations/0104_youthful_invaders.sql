CREATE TABLE "fix_dispatch_links" (
	"dispatch_id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"confirmation_id" text NOT NULL,
	"comment_id" text NOT NULL,
	"start_commit" text NOT NULL,
	"original_base_commit" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fix_dispatch_links_commit_format" CHECK ("fix_dispatch_links"."start_commit" ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$'
        and ("fix_dispatch_links"."original_base_commit" is null or "fix_dispatch_links"."original_base_commit" ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$')),
	CONSTRAINT "fix_dispatch_links_base_distinct" CHECK ("fix_dispatch_links"."original_base_commit" is null or "fix_dispatch_links"."original_base_commit" <> "fix_dispatch_links"."start_commit")
);
--> statement-breakpoint
CREATE TABLE "fix_queue_operations" (
	"human_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"operation_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"confirmation_id" text NOT NULL,
	"comment_id" text NOT NULL,
	"dispatch_id" text NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fix_queue_operations_human_id_issue_id_operation_id_pk" PRIMARY KEY("human_id","issue_id","operation_id"),
	CONSTRAINT "fix_queue_operations_operation_id_bounded" CHECK (char_length("fix_queue_operations"."operation_id") between 1 and 200),
	CONSTRAINT "fix_queue_operations_request_hash_format" CHECK ("fix_queue_operations"."request_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "fix_dispatch_links" ADD CONSTRAINT "fix_dispatch_links_dispatch_id_runner_dispatches_id_fk" FOREIGN KEY ("dispatch_id") REFERENCES "public"."runner_dispatches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_dispatch_links" ADD CONSTRAINT "fix_dispatch_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_dispatch_links" ADD CONSTRAINT "fix_dispatch_links_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_dispatch_links" ADD CONSTRAINT "fix_dispatch_links_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_dispatch_links" ADD CONSTRAINT "fix_dispatch_links_confirmation_id_fix_commit_confirmations_id_fk" FOREIGN KEY ("confirmation_id") REFERENCES "public"."fix_commit_confirmations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_dispatch_links" ADD CONSTRAINT "fix_dispatch_links_comment_id_issue_comments_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."issue_comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_queue_operations" ADD CONSTRAINT "fix_queue_operations_human_id_humans_id_fk" FOREIGN KEY ("human_id") REFERENCES "public"."humans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_queue_operations" ADD CONSTRAINT "fix_queue_operations_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_queue_operations" ADD CONSTRAINT "fix_queue_operations_confirmation_id_fix_commit_confirmations_id_fk" FOREIGN KEY ("confirmation_id") REFERENCES "public"."fix_commit_confirmations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_queue_operations" ADD CONSTRAINT "fix_queue_operations_comment_id_issue_comments_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."issue_comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_queue_operations" ADD CONSTRAINT "fix_queue_operations_dispatch_id_runner_dispatches_id_fk" FOREIGN KEY ("dispatch_id") REFERENCES "public"."runner_dispatches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "one_fix_dispatch_per_confirmation" ON "fix_dispatch_links" USING btree ("confirmation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "one_fix_dispatch_per_comment" ON "fix_dispatch_links" USING btree ("comment_id");--> statement-breakpoint
CREATE INDEX "fix_dispatch_links_issue_created" ON "fix_dispatch_links" USING btree ("issue_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "one_fix_queue_operation_per_confirmation" ON "fix_queue_operations" USING btree ("confirmation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "one_fix_queue_operation_per_dispatch" ON "fix_queue_operations" USING btree ("dispatch_id");--> statement-breakpoint
CREATE INDEX "fix_queue_operations_issue_created" ON "fix_queue_operations" USING btree ("issue_id","created_at");--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_fix_dispatch_payload" CHECK ("runner_commands"."kind" <> 'dispatch' or (
        ("runner_commands"."payload" ? 'fix') = ("runner_commands"."payload" ? 'feedback')
        and (
          not ("runner_commands"."payload" ? 'fix')
          or (
            jsonb_typeof("runner_commands"."payload" -> 'fix') = 'object'
            and jsonb_typeof("runner_commands"."payload" -> 'feedback') = 'string'
            and char_length("runner_commands"."payload" ->> 'feedback') between 1 and 20000
            and coalesce(jsonb_typeof("runner_commands"."payload" -> 'fix' -> 'commentId'), '') = 'string'
            and char_length("runner_commands"."payload" -> 'fix' ->> 'commentId') between 1 and 200
            and coalesce(jsonb_typeof("runner_commands"."payload" -> 'fix' -> 'confirmationId'), '') = 'string'
            and char_length("runner_commands"."payload" -> 'fix' ->> 'confirmationId') between 1 and 200
            and coalesce(jsonb_typeof("runner_commands"."payload" -> 'fix' -> 'startCommit'), '') = 'string'
            and ("runner_commands"."payload" -> 'fix' ->> 'startCommit') ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$'
            and (
              coalesce(jsonb_typeof("runner_commands"."payload" -> 'fix' -> 'originalBaseCommit'), '') = 'null'
              or (
                coalesce(jsonb_typeof("runner_commands"."payload" -> 'fix' -> 'originalBaseCommit'), '') = 'string'
                and ("runner_commands"."payload" -> 'fix' ->> 'originalBaseCommit') ~ '^(?:[0-9a-f]{40}|[0-9a-f]{64})$'
              )
            )
          )
        )
      ));