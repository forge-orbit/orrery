-- #407 correction: issue_review_visits.requirements_revision_id is the
-- immutable entry snapshot. A preview binds the visit identity (review_visit_id)
-- and separately the latest requirements revision for the same issue, so fresh
-- previews and confirmations remain possible within one Review visit after an
-- edit. Old confirmations (or stale revisions) remain refused because the
-- referenced requirements revision must still be the latest for the issue.
CREATE OR REPLACE FUNCTION "require_review_preflight_matches_visit"() RETURNS trigger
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
    RAISE EXCEPTION 'review preflight must match its active issue, project, visit and latest requirements revision'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "require_review_confirmation_binding"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "review_preflights" p
    WHERE p."id" = NEW."preflight_id"
      AND p."state" = 'resolved'
      AND p."workspace_id" = NEW."workspace_id"
      AND p."project_id" = NEW."project_id"
      AND p."issue_id" = NEW."issue_id"
      AND p."review_visit_id" = NEW."review_visit_id"
      AND p."requirements_revision_id" = NEW."requirements_revision_id"
      AND p."runner_id" = NEW."runner_id"
      AND p."base_commit" = NEW."base_commit"
      AND p."head_commit" = NEW."head_commit"
  ) THEN
    RAISE EXCEPTION 'review confirmation must bind to its resolved preflight pair, Runner, visit and requirements revision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM "issue_review_visits" v
    INNER JOIN "issues" i ON i."id" = v."issue_id"
    INNER JOIN "issue_requirements_revisions" r ON r."id" = NEW."requirements_revision_id"
    WHERE v."id" = NEW."review_visit_id"
      AND v."issue_id" = NEW."issue_id"
      AND v."exited_at" IS NULL
      AND r."issue_id" = NEW."issue_id"
      AND NOT EXISTS (
        SELECT 1
        FROM "issue_requirements_revisions" newer
        WHERE newer."issue_id" = NEW."issue_id"
          AND newer."revision" > r."revision"
      )
      AND i."status" = 'review'
      AND i."deleted_at" IS NULL
  ) THEN
    RAISE EXCEPTION 'review confirmation requires its open Review visit and latest requirements revision'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
