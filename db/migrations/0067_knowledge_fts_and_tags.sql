ALTER TABLE "knowledge_entries" ADD COLUMN "tags" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD COLUMN "search_vector" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce("title", '')), 'A') || setweight(to_tsvector('english', coalesce("body", '')), 'B')) STORED;--> statement-breakpoint
CREATE INDEX "knowledge_entries_tags_gin" ON "knowledge_entries" USING gin ("tags");--> statement-breakpoint
CREATE INDEX "knowledge_entries_search_vector_gin" ON "knowledge_entries" USING gin ("search_vector");--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_tags_limit" CHECK (cardinality("knowledge_entries"."tags") <= 10);--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_tags_format" CHECK (cardinality("knowledge_entries"."tags") = 0 or (
        array_position("knowledge_entries"."tags", null) is null
        and array_to_string("knowledge_entries"."tags", ',') ~ '^[a-z0-9][a-z0-9-]{0,47}(,[a-z0-9][a-z0-9-]{0,47})*$'
        and length(array_to_string("knowledge_entries"."tags", ',')) - length(replace(array_to_string("knowledge_entries"."tags", ','), ',', '')) = cardinality("knowledge_entries"."tags") - 1
      ));--> statement-breakpoint
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_tags_unique" CHECK (cardinality("knowledge_entries"."tags") <= 1 or array_to_string("knowledge_entries"."tags", ',') !~ '(^|,)([^,]+),(.*,)?\2(,|$)');
