ALTER TABLE "review_attempt_contexts" ADD COLUMN "catalog_revision" text;--> statement-breakpoint
ALTER TABLE "review_attempt_contexts" ADD CONSTRAINT "review_attempt_contexts_catalog_revision" CHECK ((
        ("review_attempt_contexts"."mode" = 'inspect' and "review_attempt_contexts"."catalog_revision" is null)
        or ("review_attempt_contexts"."mode" = 'verify' and "review_attempt_contexts"."catalog_revision" ~ '^[0-9a-f]{64}$')
      ));