-- A Dispatch and its Work session share one immutable purpose. The column
-- default keeps every historical row and request on implementation; these
-- triggers make the choice final once the row exists.
CREATE FUNCTION "reject_purpose_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."purpose" IS DISTINCT FROM OLD."purpose" THEN
    RAISE EXCEPTION 'purpose is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "runner_dispatches_purpose_immutable"
BEFORE UPDATE ON "runner_dispatches"
FOR EACH ROW EXECUTE FUNCTION "reject_purpose_change"();
--> statement-breakpoint
CREATE TRIGGER "work_sessions_purpose_immutable"
BEFORE UPDATE ON "work_sessions"
FOR EACH ROW EXECUTE FUNCTION "reject_purpose_change"();
