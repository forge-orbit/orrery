ALTER TABLE "runner_commands" DROP CONSTRAINT "runner_commands_dispatch_ids";--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_resolve_fix_commit_payload" CHECK ("runner_commands"."kind" <> 'resolve_fix_commit' or (
        jsonb_typeof("runner_commands"."payload") = 'object'
        and jsonb_typeof("runner_commands"."payload" -> 'preflightId') = 'string'
        and char_length("runner_commands"."payload" ->> 'preflightId') between 1 and 200
        and jsonb_typeof("runner_commands"."payload" -> 'issueId') = 'string'
        and char_length("runner_commands"."payload" ->> 'issueId') between 1 and 200
        and jsonb_typeof("runner_commands"."payload" -> 'revision') = 'string'
        and char_length("runner_commands"."payload" ->> 'revision') between 1 and 200
      ));--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_dispatch_ids" CHECK (("runner_commands"."kind" in ('dispatch', 'cancel', 'input_resolved') and "runner_commands"."dispatch_id" is not null and "runner_commands"."dispatch_attempt_id" is not null) or ("runner_commands"."kind" in ('probe_model', 'probe_catalog', 'resolve_review_target', 'resolve_fix_commit') and "runner_commands"."dispatch_id" is null and "runner_commands"."dispatch_attempt_id" is null));