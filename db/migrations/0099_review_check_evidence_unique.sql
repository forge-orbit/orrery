-- Custom SQL migration file, put your code below! --
-- #401/#417: trusted check evidence must name exactly the frozen verify
-- selection once each. Counting rows alone allowed duplicate check ids with
-- another selected id omitted; require distinct ids too.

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
     AND jsonb_typeof(NEW."checks") = 'array'
     AND jsonb_array_length(NEW."checks") = cardinality(c."check_ids")
     AND NOT EXISTS (
       SELECT 1
       FROM jsonb_array_elements(NEW."checks") AS item
       WHERE NOT (item ->> 'id' = ANY(c."check_ids"))
     )
     AND (
       SELECT count(DISTINCT item ->> 'id')
       FROM jsonb_array_elements(NEW."checks") AS item
     ) = jsonb_array_length(NEW."checks")
    WHERE ws."id" = NEW."work_session_id"
      AND ws."issue_id" = NEW."issue_id"
      AND ws."purpose" = 'review'
      AND ws."status" = 'active'
      AND ws."lease_expires_at" > statement_timestamp()
  ) THEN
    RAISE EXCEPTION 'review check report requires a live verify attempt and exactly its selected checks once'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
