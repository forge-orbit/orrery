ALTER TABLE "work_sessions" ADD COLUMN "plan_steps" jsonb;--> statement-breakpoint
ALTER TABLE "work_sessions" ADD COLUMN "plan_steps_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_plan_steps_valid" CHECK ((
        "work_sessions"."plan_steps" is null
        or (
          jsonb_typeof("work_sessions"."plan_steps") = 'array'
          and jsonb_array_length("work_sessions"."plan_steps") <= 50
          and not jsonb_path_exists(
            "work_sessions"."plan_steps",
            '$[*] ? (
                @.type() != "object"
                || !exists(@.title)
                || @.title.type() != "string"
                || @.title == ""
                || @.title like_regex "^.{255}.{246}" flag "s"
                || !exists(@.status)
                || @.status.type() != "string"
                || (@.status != "done" && @.status != "now" && @.status != "next")
              )'
          )
        )
      ));--> statement-breakpoint
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_plan_steps_seq_nonnegative" CHECK ("work_sessions"."plan_steps_seq" >= 0);