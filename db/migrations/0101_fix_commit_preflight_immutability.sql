-- #438/#443: a fix-commit preflight settles once and keeps its request and
-- binding fields immutable. A confirmation must match a resolved preflight on
-- every binding field (issue, visit, latest requirements revision, expected
-- review attempt, Runner, Agent, execution options and resolved commit) while
-- the Review visit is still open, and is itself immutable.
CREATE FUNCTION "reject_fix_commit_preflight_update"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."state" <> 'pending' THEN
    RAISE EXCEPTION 'fix commit preflight result is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."workspace_id" IS DISTINCT FROM OLD."workspace_id"
     OR NEW."project_id" IS DISTINCT FROM OLD."project_id"
     OR NEW."issue_id" IS DISTINCT FROM OLD."issue_id"
     OR NEW."review_visit_id" IS DISTINCT FROM OLD."review_visit_id"
     OR NEW."requirements_revision_id" IS DISTINCT FROM OLD."requirements_revision_id"
     OR NEW."expected_review_dispatch_id" IS DISTINCT FROM OLD."expected_review_dispatch_id"
     OR NEW."expected_review_attempt_id" IS DISTINCT FROM OLD."expected_review_attempt_id"
     OR NEW."runner_id" IS DISTINCT FROM OLD."runner_id"
     OR NEW."agent_id" IS DISTINCT FROM OLD."agent_id"
     OR NEW."harness" IS DISTINCT FROM OLD."harness"
     OR NEW."model" IS DISTINCT FROM OLD."model"
     OR NEW."effort" IS DISTINCT FROM OLD."effort"
     OR NEW."requested_by_human_id" IS DISTINCT FROM OLD."requested_by_human_id"
     OR NEW."source" IS DISTINCT FROM OLD."source"
     OR NEW."source_report_id" IS DISTINCT FROM OLD."source_report_id"
     OR NEW."revision_input" IS DISTINCT FROM OLD."revision_input"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
  THEN
    RAISE EXCEPTION 'fix commit preflight request is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."state" = OLD."state" THEN
    RAISE EXCEPTION 'fix commit preflight update must settle a pending request'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "fix_commit_preflights_result_immutable"
BEFORE UPDATE ON "fix_commit_preflights"
FOR EACH ROW EXECUTE FUNCTION "reject_fix_commit_preflight_update"();--> statement-breakpoint
CREATE FUNCTION "require_fix_commit_preflight_matches_visit"() RETURNS trigger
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
    RAISE EXCEPTION 'fix commit preflight must match its active issue, project, visit and latest requirements revision'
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
$$;--> statement-breakpoint
CREATE TRIGGER "fix_commit_preflights_match_visit"
BEFORE INSERT ON "fix_commit_preflights"
FOR EACH ROW EXECUTE FUNCTION "require_fix_commit_preflight_matches_visit"();--> statement-breakpoint
CREATE FUNCTION "require_fix_commit_confirmation_binding"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "fix_commit_preflights" p
    WHERE p."id" = NEW."preflight_id"
      AND p."state" = 'resolved'
      AND p."workspace_id" = NEW."workspace_id"
      AND p."project_id" = NEW."project_id"
      AND p."issue_id" = NEW."issue_id"
      AND p."review_visit_id" = NEW."review_visit_id"
      AND p."requirements_revision_id" = NEW."requirements_revision_id"
      AND p."expected_review_dispatch_id" IS NOT DISTINCT FROM NEW."expected_review_dispatch_id"
      AND p."expected_review_attempt_id" IS NOT DISTINCT FROM NEW."expected_review_attempt_id"
      AND p."runner_id" = NEW."runner_id"
      AND p."agent_id" = NEW."agent_id"
      AND p."harness" IS NOT DISTINCT FROM NEW."harness"
      AND p."model" IS NOT DISTINCT FROM NEW."model"
      AND p."effort" IS NOT DISTINCT FROM NEW."effort"
      AND p."resolved_commit" = NEW."resolved_commit"
  ) THEN
    RAISE EXCEPTION 'fix commit confirmation must bind to its resolved preflight commit, Runner, Agent, execution options, attempt, visit and requirements revision'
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
    RAISE EXCEPTION 'fix commit confirmation requires its open Review visit and latest requirements revision'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "fix_commit_confirmations_binding"
BEFORE INSERT ON "fix_commit_confirmations"
FOR EACH ROW EXECUTE FUNCTION "require_fix_commit_confirmation_binding"();--> statement-breakpoint
CREATE FUNCTION "reject_fix_commit_confirmation_update"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'fix commit confirmation is immutable'
    USING ERRCODE = 'check_violation';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "fix_commit_confirmations_immutable"
BEFORE UPDATE ON "fix_commit_confirmations"
FOR EACH ROW EXECUTE FUNCTION "reject_fix_commit_confirmation_update"();
