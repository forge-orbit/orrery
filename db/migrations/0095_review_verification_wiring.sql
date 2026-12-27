-- Custom SQL migration file, put your code below! --
-- #417: freeze the exact selected checks on the immutable attempt context,
-- copy them into reports, and require trusted check outcomes to belong to the
-- selected set. Existing rows default to an empty list under inspect mode.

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
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
  THEN
    RAISE EXCEPTION 'review attempt context is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "require_review_report_live_attempt"() RETURNS trigger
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
     AND c."check_ids" = NEW."check_ids"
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
CREATE OR REPLACE FUNCTION "require_review_check_report_verify_attempt"() RETURNS trigger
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
     AND array_length(c."check_ids", 1) = jsonb_array_length(NEW."checks")
     AND NOT EXISTS (
       SELECT 1
       FROM jsonb_array_elements(NEW."checks") AS item
       WHERE NOT (item ->> 'id' = ANY(c."check_ids"))
     )
    WHERE ws."id" = NEW."work_session_id"
      AND ws."issue_id" = NEW."issue_id"
      AND ws."purpose" = 'review'
      AND ws."status" = 'active'
      AND ws."lease_expires_at" > statement_timestamp()
  ) THEN
    RAISE EXCEPTION 'review check report requires a live verify attempt and only its selected checks'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
