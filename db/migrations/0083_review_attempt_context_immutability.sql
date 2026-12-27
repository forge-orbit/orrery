-- Custom SQL migration file, put your code below! --
-- #408: what a Review attempt was dispatched against is evidence, not mutable
-- state. Freeze the captured columns, and reject a context whose visit or
-- requirements revision belongs to another issue or disagrees with the visit.
CREATE FUNCTION "reject_review_attempt_context_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."dispatch_id" IS DISTINCT FROM OLD."dispatch_id"
     OR NEW."issue_id" IS DISTINCT FROM OLD."issue_id"
     OR NEW."review_visit_id" IS DISTINCT FROM OLD."review_visit_id"
     OR NEW."requirements_revision_id" IS DISTINCT FROM OLD."requirements_revision_id"
     OR NEW."discussion_cutoff_at" IS DISTINCT FROM OLD."discussion_cutoff_at"
     OR NEW."base_sha" IS DISTINCT FROM OLD."base_sha"
     OR NEW."head_sha" IS DISTINCT FROM OLD."head_sha"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
  THEN
    RAISE EXCEPTION 'review attempt context is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "review_attempt_contexts_immutable"
BEFORE UPDATE ON "review_attempt_contexts"
FOR EACH ROW EXECUTE FUNCTION "reject_review_attempt_context_change"();
--> statement-breakpoint
CREATE FUNCTION "require_review_attempt_context_matches_visit"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "issue_review_visits" v
    INNER JOIN "runner_dispatches" d ON d."issue_id" = v."issue_id"
    WHERE v."id" = NEW."review_visit_id"
      AND v."issue_id" = NEW."issue_id"
      AND v."requirements_revision_id" = NEW."requirements_revision_id"
      AND d."id" = NEW."dispatch_id"
      AND d."purpose" = 'review'
  ) THEN
    RAISE EXCEPTION 'review attempt context must match its visit, revision and review dispatch'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "review_attempt_contexts_match_visit"
BEFORE INSERT ON "review_attempt_contexts"
FOR EACH ROW EXECUTE FUNCTION "require_review_attempt_context_matches_visit"();
