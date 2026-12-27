-- #404: a captured requirements snapshot and the fields a Review visit froze
-- are data, not mutable state. Enforce that in Postgres so a direct write or a
-- future service cannot silently rewrite what a review was dispatched with.
CREATE FUNCTION "reject_requirements_revision_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."issue_id" IS DISTINCT FROM OLD."issue_id"
     OR NEW."revision" IS DISTINCT FROM OLD."revision"
     OR NEW."title" IS DISTINCT FROM OLD."title"
     OR NEW."body" IS DISTINCT FROM OLD."body"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
  THEN
    RAISE EXCEPTION 'requirements revision is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "issue_requirements_revisions_immutable"
BEFORE UPDATE ON "issue_requirements_revisions"
FOR EACH ROW EXECUTE FUNCTION "reject_requirements_revision_change"();
--> statement-breakpoint
CREATE FUNCTION "reject_review_visit_freeze_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."issue_id" IS DISTINCT FROM OLD."issue_id"
     OR NEW."sequence" IS DISTINCT FROM OLD."sequence"
     OR NEW."requirements_revision_id" IS DISTINCT FROM OLD."requirements_revision_id"
     OR NEW."source" IS DISTINCT FROM OLD."source"
     OR NEW."entered_at" IS DISTINCT FROM OLD."entered_at"
     OR NEW."discussion_boundary_at" IS DISTINCT FROM OLD."discussion_boundary_at"
  THEN
    RAISE EXCEPTION 'review visit freeze is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "issue_review_visits_freeze_immutable"
BEFORE UPDATE ON "issue_review_visits"
FOR EACH ROW EXECUTE FUNCTION "reject_review_visit_freeze_change"();
--> statement-breakpoint
CREATE FUNCTION "require_review_visit_revision_same_issue"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "issue_requirements_revisions" r
    WHERE r."id" = NEW."requirements_revision_id"
      AND r."issue_id" = NEW."issue_id"
  ) THEN
    RAISE EXCEPTION 'review visit revision belongs to another issue'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "issue_review_visits_revision_same_issue"
BEFORE INSERT OR UPDATE ON "issue_review_visits"
FOR EACH ROW EXECUTE FUNCTION "require_review_visit_revision_same_issue"();
