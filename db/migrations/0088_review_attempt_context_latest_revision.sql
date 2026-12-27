-- #408 correction: issue_review_visits.requirements_revision_id is the
-- immutable entry snapshot. A Review attempt context binds the visit identity
-- and separately the latest requirements revision for the same issue at
-- acceptance, so seeding an attempt after an edit in the same open Review
-- visit works while stale revisions remain refused.
CREATE OR REPLACE FUNCTION "require_review_attempt_context_matches_visit"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "issue_review_visits" v
    INNER JOIN "runner_dispatches" d ON d."issue_id" = v."issue_id"
    INNER JOIN "issue_requirements_revisions" r ON r."issue_id" = v."issue_id"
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
  ) THEN
    RAISE EXCEPTION 'review attempt context must match its visit, latest requirements revision and review dispatch'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
