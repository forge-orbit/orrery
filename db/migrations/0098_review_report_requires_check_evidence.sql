-- Custom SQL migration file, put your code below! --
-- #417: a verify report may publish only after trusted Runner check
-- observations for its selected checks have been reported for that live
-- attempt. Inspection reports keep their existing no-check behavior.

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
      AND (
        c."mode" = 'inspect'
        OR EXISTS (
          SELECT 1
          FROM "review_check_reports" cr
          WHERE cr."dispatch_id" = d."id"
            AND cr."work_session_id" = ws."id"
            AND cr."issue_id" = ws."issue_id"
        )
      )
  ) THEN
    RAISE EXCEPTION 'review report requires a live review attempt matching its context and requirements snapshot, and trusted check evidence for verify'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
