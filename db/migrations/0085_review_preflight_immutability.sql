-- #407: a review preflight is a durable request whose resolved pair and change
-- summary are evidence, never mutable state. Only a pending row may settle
-- once; the identity and request inputs stay immutable. A confirmation must
-- bind to one resolved preflight row (issue, Runner, visit, requirements
-- revision and exact pair) while its Review visit is still open, and is itself
-- immutable.
CREATE FUNCTION "reject_review_preflight_update"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."state" <> 'pending' THEN
    RAISE EXCEPTION 'review preflight result is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."workspace_id" IS DISTINCT FROM OLD."workspace_id"
     OR NEW."project_id" IS DISTINCT FROM OLD."project_id"
     OR NEW."issue_id" IS DISTINCT FROM OLD."issue_id"
     OR NEW."review_visit_id" IS DISTINCT FROM OLD."review_visit_id"
     OR NEW."requirements_revision_id" IS DISTINCT FROM OLD."requirements_revision_id"
     OR NEW."runner_id" IS DISTINCT FROM OLD."runner_id"
     OR NEW."requested_by_human_id" IS DISTINCT FROM OLD."requested_by_human_id"
     OR NEW."source" IS DISTINCT FROM OLD."source"
     OR NEW."base_input" IS DISTINCT FROM OLD."base_input"
     OR NEW."head_input" IS DISTINCT FROM OLD."head_input"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
  THEN
    RAISE EXCEPTION 'review preflight request is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."state" = OLD."state" THEN
    RAISE EXCEPTION 'review preflight update must settle a pending request'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "review_preflights_result_immutable"
BEFORE UPDATE ON "review_preflights"
FOR EACH ROW EXECUTE FUNCTION "reject_review_preflight_update"();
--> statement-breakpoint
CREATE FUNCTION "require_review_preflight_matches_visit"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "issues" i
    INNER JOIN "projects" p ON p."id" = i."project_id"
    INNER JOIN "issue_review_visits" v ON v."issue_id" = i."id"
    WHERE i."id" = NEW."issue_id"
      AND i."project_id" = NEW."project_id"
      AND p."workspace_id" = NEW."workspace_id"
      AND i."deleted_at" IS NULL
      AND p."deleted_at" IS NULL
      AND v."id" = NEW."review_visit_id"
      AND v."exited_at" IS NULL
      AND v."requirements_revision_id" = NEW."requirements_revision_id"
  ) THEN
    RAISE EXCEPTION 'review preflight must match its active issue, project, visit and requirements revision'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "review_preflights_match_visit"
BEFORE INSERT ON "review_preflights"
FOR EACH ROW EXECUTE FUNCTION "require_review_preflight_matches_visit"();
--> statement-breakpoint
CREATE FUNCTION "require_review_confirmation_binding"() RETURNS trigger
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
    WHERE v."id" = NEW."review_visit_id"
      AND v."issue_id" = NEW."issue_id"
      AND v."exited_at" IS NULL
      AND v."requirements_revision_id" = NEW."requirements_revision_id"
      AND i."status" = 'review'
      AND i."deleted_at" IS NULL
  ) THEN
    RAISE EXCEPTION 'review confirmation requires its open Review visit'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "review_preflight_confirmations_binding"
BEFORE INSERT ON "review_preflight_confirmations"
FOR EACH ROW EXECUTE FUNCTION "require_review_confirmation_binding"();
--> statement-breakpoint
CREATE FUNCTION "reject_review_confirmation_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'review confirmation is immutable'
    USING ERRCODE = 'check_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "review_preflight_confirmations_immutable"
BEFORE UPDATE ON "review_preflight_confirmations"
FOR EACH ROW EXECUTE FUNCTION "reject_review_confirmation_change"();
