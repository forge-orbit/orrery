-- Custom SQL migration file, put your code below! --
-- #417: bind the opaque owner-approved check catalog revision to the immutable
-- attempt context so neither dispatch nor queued command can silently change it.

CREATE OR REPLACE FUNCTION "reject_review_attempt_context_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."dispatch_id" IS DISTINCT FROM OLD."dispatch_id"
     OR NEW."issue_id" IS DISTINCT FROM OLD."issue_id"
     OR NEW."review_visit_id" IS DISTINCT FROM OLD."review_visit_id"
     OR NEW."requirements_revision_id" IS DISTINCT FROM OLD."requirements_revision_id"
     OR NEW."preflight_confirmation_id" IS DISTINCT FROM OLD."preflight_confirmation_id"
     OR NEW."discussion_cutoff_at" IS DISTINCT FROM OLD."discussion_cutoff_at"
     OR NEW."base_sha" IS DISTINCT FROM OLD."base_sha"
     OR NEW."head_sha" IS DISTINCT FROM OLD."head_sha"
     OR NEW."mode" IS DISTINCT FROM OLD."mode"
     OR NEW."check_ids" IS DISTINCT FROM OLD."check_ids"
     OR NEW."catalog_revision" IS DISTINCT FROM OLD."catalog_revision"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
  THEN
    RAISE EXCEPTION 'review attempt context is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
