ALTER TABLE "review_attempt_contexts" ADD COLUMN "check_ids" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "review_check_reports" ADD COLUMN "run" jsonb;--> statement-breakpoint
ALTER TABLE "review_reports" ADD COLUMN "check_ids" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "review_reports" ADD COLUMN "observed_check_run" jsonb;--> statement-breakpoint
ALTER TABLE "review_attempt_contexts" ADD CONSTRAINT "review_attempt_contexts_check_ids" CHECK (cardinality("review_attempt_contexts"."check_ids") <= 32
        and array_position("review_attempt_contexts"."check_ids", null) is null
        and (
          ("review_attempt_contexts"."mode" = 'inspect' and cardinality("review_attempt_contexts"."check_ids") = 0)
          or (
            "review_attempt_contexts"."mode" = 'verify'
            and cardinality("review_attempt_contexts"."check_ids") between 1 and 32
            and array_to_string("review_attempt_contexts"."check_ids", ',') ~ '^[a-z0-9][a-z0-9_-]{0,63}(,[a-z0-9][a-z0-9_-]{0,63})*$'
          )
        ));--> statement-breakpoint
ALTER TABLE "review_check_reports" ADD CONSTRAINT "review_check_reports_run_shape" CHECK ("review_check_reports"."run" is null or jsonb_typeof("review_check_reports"."run") = 'object');--> statement-breakpoint
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_check_ids" CHECK (cardinality("review_reports"."check_ids") <= 32
        and array_position("review_reports"."check_ids", null) is null
        and (
          ("review_reports"."mode" = 'inspect' and cardinality("review_reports"."check_ids") = 0)
          or (
            "review_reports"."mode" = 'verify'
            and cardinality("review_reports"."check_ids") between 1 and 32
            and array_to_string("review_reports"."check_ids", ',') ~ '^[a-z0-9][a-z0-9_-]{0,63}(,[a-z0-9][a-z0-9_-]{0,63})*$'
          )
        ));--> statement-breakpoint
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_observed_check_run_shape" CHECK ("review_reports"."observed_check_run" is null or jsonb_typeof("review_reports"."observed_check_run") = 'object');