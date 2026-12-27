-- Custom SQL migration file, put your code below! --
-- #410: one durable review report per live Review attempt. Publication is
-- atomic with session completion, and the stored snapshot is immutable.

CREATE OR REPLACE FUNCTION "reject_review_attempt_context_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."dispatch_id" IS DISTINCT FROM OLD."dispatch_id"
     OR NEW."issue_id" IS DISTINCT FROM OLD."issue_id"
     OR NEW."review_visit_id" IS DISTINCT FROM OLD."review_visit_id"
     OR NEW."requirements_revision_id" IS DISTINCT FROM OLD."requirements_revision_id"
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
CREATE FUNCTION "reject_review_report_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'review report is immutable'
    USING ERRCODE = 'check_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "review_reports_immutable"
BEFORE UPDATE ON "review_reports"
FOR EACH ROW EXECUTE FUNCTION "reject_review_report_change"();
--> statement-breakpoint
CREATE FUNCTION "require_review_report_live_attempt"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "work_sessions" ws
    INNER JOIN "runner_dispatches" d
      ON d."id" = NEW."dispatch_id"
     AND d."work_session_id" = ws."id"
     AND d."issue_id" = ws."issue_id"
     AND d."purpose" = 'review'
    INNER JOIN "review_attempt_contexts" c
      ON c."dispatch_id" = d."id"
     AND c."issue_id" = ws."issue_id"
     AND c."review_visit_id" = NEW."review_visit_id"
     AND c."requirements_revision_id" = NEW."requirements_revision_id"
     AND c."discussion_cutoff_at" = NEW."discussion_cutoff_at"
     AND c."base_sha" = NEW."base_sha"
     AND c."head_sha" = NEW."head_sha"
     AND c."mode" = NEW."mode"
    INNER JOIN "issue_requirements_revisions" r
      ON r."id" = NEW."requirements_revision_id"
     AND r."issue_id" = ws."issue_id"
     AND r."revision" = NEW."requirements_revision"
     AND r."title" = NEW."requirements_title"
     AND r."body" = NEW."requirements_body"
    INNER JOIN "issue_review_visits" v
      ON v."id" = NEW."review_visit_id"
     AND v."issue_id" = ws."issue_id"
     AND v."exited_at" IS NULL
    WHERE ws."id" = NEW."work_session_id"
      AND ws."issue_id" = NEW."issue_id"
      AND ws."purpose" = 'review'
      AND ws."status" = 'active'
      AND ws."lease_expires_at" > statement_timestamp()
  ) THEN
    RAISE EXCEPTION 'review report requires a live review attempt matching its context and requirements snapshot'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "review_reports_match_live_attempt"
BEFORE INSERT ON "review_reports"
FOR EACH ROW EXECUTE FUNCTION "require_review_report_live_attempt"();
--> statement-breakpoint
CREATE FUNCTION "require_review_report_for_completion"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."purpose" = 'review'
     AND NEW."status" = 'completed'
     AND OLD."status" IS DISTINCT FROM 'completed'
     AND NOT EXISTS (
       SELECT 1 FROM "review_reports" r WHERE r."work_session_id" = NEW."id"
     )
  THEN
    RAISE EXCEPTION 'a completed review session requires a review report'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "work_sessions_review_completion_requires_report"
BEFORE UPDATE ON "work_sessions"
FOR EACH ROW EXECUTE FUNCTION "require_review_report_for_completion"();
--> statement-breakpoint
CREATE FUNCTION "reject_review_check_report_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'review check report is immutable'
    USING ERRCODE = 'check_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "review_check_reports_immutable"
BEFORE UPDATE ON "review_check_reports"
FOR EACH ROW EXECUTE FUNCTION "reject_review_check_report_change"();
--> statement-breakpoint
CREATE FUNCTION "require_review_check_report_verify_attempt"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "work_sessions" ws
    INNER JOIN "runner_dispatches" d
      ON d."id" = NEW."dispatch_id"
     AND d."work_session_id" = ws."id"
     AND d."issue_id" = NEW."issue_id"
     AND d."runner_id" = NEW."runner_id"
     AND d."purpose" = 'review'
    INNER JOIN "review_attempt_contexts" c
      ON c."dispatch_id" = d."id"
     AND c."issue_id" = NEW."issue_id"
     AND c."mode" = 'verify'
    WHERE ws."id" = NEW."work_session_id"
      AND ws."issue_id" = NEW."issue_id"
      AND ws."purpose" = 'review'
      AND ws."status" = 'active'
      AND ws."lease_expires_at" > statement_timestamp()
  ) THEN
    RAISE EXCEPTION 'review check report requires a live verify attempt'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "review_check_reports_match_live_attempt"
BEFORE INSERT ON "review_check_reports"
FOR EACH ROW EXECUTE FUNCTION "require_review_check_report_verify_attempt"();
--> statement-breakpoint
CREATE FUNCTION "reject_review_termination_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'review attempt termination is immutable'
    USING ERRCODE = 'check_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "review_attempt_terminations_immutable"
BEFORE UPDATE ON "review_attempt_terminations"
FOR EACH ROW EXECUTE FUNCTION "reject_review_termination_change"();
--> statement-breakpoint
-- #410 reminder: a visit's requirements_revision_id stays the immutable entry
-- snapshot, but a later attempt in the same visit may pin a newer revision of
-- the same issue (after a title/body edit). Keep the visit-open and review
-- dispatch checks, and allow any revision of the issue at or after the entry one.
CREATE OR REPLACE FUNCTION "require_review_attempt_context_matches_visit"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "issue_review_visits" v
    INNER JOIN "issue_requirements_revisions" entry
      ON entry."id" = v."requirements_revision_id"
    INNER JOIN "issue_requirements_revisions" r
      ON r."id" = NEW."requirements_revision_id"
     AND r."issue_id" = v."issue_id"
     AND r."revision" >= entry."revision"
    INNER JOIN "runner_dispatches" d
      ON d."id" = NEW."dispatch_id"
     AND d."issue_id" = v."issue_id"
     AND d."purpose" = 'review'
    WHERE v."id" = NEW."review_visit_id"
      AND v."issue_id" = NEW."issue_id"
      AND v."exited_at" IS NULL
  ) THEN
    RAISE EXCEPTION 'review attempt context must match its visit and a current requirements revision of a review dispatch'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
