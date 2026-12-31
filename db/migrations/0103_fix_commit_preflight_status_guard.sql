-- #443 review fix: ensure fix_commit_preflights INSERT requires issues.status = 'review'
-- matching require_fix_commit_confirmation_binding and the server service guard.
CREATE OR REPLACE FUNCTION "require_fix_commit_preflight_matches_visit"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "issues" i
    INNER JOIN "projects" p ON p."id" = i."project_id"
    INNER JOIN "issue_review_visits" v ON v."issue_id" = i."id"
    INNER JOIN "issue_requirements_revisions" r ON r."issue_id" = i."id"
    WHERE i."id" = NEW."issue_id"
      AND i."project_id" = NEW."project_id"
      AND p."workspace_id" = NEW."workspace_id"
      AND i."status" = 'review'
      AND i."deleted_at" IS NULL
      AND p."deleted_at" IS NULL
      AND v."id" = NEW."review_visit_id"
      AND v."exited_at" IS NULL
      AND r."id" = NEW."requirements_revision_id"
      AND NOT EXISTS (
        SELECT 1
        FROM "issue_requirements_revisions" newer
        WHERE newer."issue_id" = NEW."issue_id"
          AND newer."revision" > r."revision"
      )
  ) THEN
    RAISE EXCEPTION 'fix commit preflight must match its active issue in Review, project, visit and latest requirements revision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."source" = 'report' AND NOT EXISTS (
    SELECT 1
    FROM "review_reports" rr
    WHERE rr."id" = NEW."source_report_id"
      AND rr."issue_id" = NEW."issue_id"
      AND rr."review_visit_id" = NEW."review_visit_id"
  ) THEN
    RAISE EXCEPTION 'fix commit preflight report source must belong to its issue and open Review visit'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
