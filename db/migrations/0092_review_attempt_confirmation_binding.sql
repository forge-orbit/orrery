-- Custom SQL migration file, put your code below! --
-- #411: a production Review attempt context is bound to the exact confirmed
-- preflight pair for the same Runner, visit and requirements revision. Legacy
-- fixture contexts leave the new column null; every public dispatch and
-- acceptance path requires and revalidates the confirmation.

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
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
  THEN
    RAISE EXCEPTION 'review attempt context is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "require_review_attempt_context_matches_visit"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "issue_review_visits" v
    INNER JOIN "runner_dispatches" d ON d."issue_id" = v."issue_id"
    INNER JOIN "issue_requirements_revisions" r ON r."issue_id" = v."issue_id"
    INNER JOIN "issues" i ON i."id" = v."issue_id"
    INNER JOIN "projects" p ON p."id" = i."project_id"
    WHERE v."id" = NEW."review_visit_id"
      AND v."issue_id" = NEW."issue_id"
      AND d."id" = NEW."dispatch_id"
      AND d."purpose" = 'review'
      AND r."id" = NEW."requirements_revision_id"
      AND r."issue_id" = NEW."issue_id"
      AND NOT EXISTS (
        SELECT 1
        FROM "issue_requirements_revisions" newer
        WHERE newer."issue_id" = NEW."issue_id"
          AND newer."revision" > r."revision"
      )
      AND (
        NEW."preflight_confirmation_id" IS NULL
        OR EXISTS (
          SELECT 1
          FROM "review_preflight_confirmations" c
          WHERE c."id" = NEW."preflight_confirmation_id"
            AND c."workspace_id" = p."workspace_id"
            AND c."project_id" = i."project_id"
            AND c."issue_id" = NEW."issue_id"
            AND c."review_visit_id" = NEW."review_visit_id"
            AND c."requirements_revision_id" = NEW."requirements_revision_id"
            AND c."runner_id" = d."runner_id"
            AND c."base_commit" = NEW."base_sha"
            AND c."head_commit" = NEW."head_sha"
        )
      )
  ) THEN
    RAISE EXCEPTION 'review attempt context must match its visit, latest requirements revision, confirmed comparison and review dispatch'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
