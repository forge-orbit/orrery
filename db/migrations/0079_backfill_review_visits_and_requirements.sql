-- #404: initialize requirements history and the current Review visit for data
-- that predates the additive tables. Nothing here invents history: each issue
-- gets one revision holding the text it has now, and each issue already in
-- Review gets one open visit dated from the activity that moved it there.
INSERT INTO "issue_requirements_revisions" ("id", "issue_id", "revision", "title", "body", "created_at")
SELECT gen_random_uuid()::text, i."id", 1, i."title", i."body", i."updated_at"
FROM "issues" i
WHERE i."purged_at" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "issue_requirements_revisions" r WHERE r."issue_id" = i."id"
  );
--> statement-breakpoint
WITH last_review_entry AS (
  SELECT a."issue_id", max(a."created_at") AS "entered_at"
  FROM "project_activity" a
  WHERE a."issue_id" IS NOT NULL
    AND (
      a."type" = 'issue_review_handoff'
      OR (
        a."type" = 'issue_edited'
        AND a."detail" -> 'changes' @> '[{"kind": "status", "to": "review"}]'::jsonb
      )
      OR (
        a."type" = 'issue_reopened'
        AND a."detail" ->> 'to' = 'review'
      )
    )
  GROUP BY a."issue_id"
)
INSERT INTO "issue_review_visits" (
  "id",
  "issue_id",
  "sequence",
  "requirements_revision_id",
  "source",
  "entered_at",
  "discussion_boundary_at"
)
SELECT
  gen_random_uuid()::text,
  i."id",
  1,
  r."id",
  'backfill',
  -- Creation time is the safest lower bound for an issue created directly in
  -- Review, where no transition activity exists.
  coalesce(v."entered_at", i."created_at"),
  coalesce(v."entered_at", i."created_at")
FROM "issues" i
INNER JOIN (
  SELECT DISTINCT ON ("issue_id") "id", "issue_id"
  FROM "issue_requirements_revisions"
  ORDER BY "issue_id", "revision" DESC
) r ON r."issue_id" = i."id"
LEFT JOIN last_review_entry v ON v."issue_id" = i."id"
WHERE i."status" = 'review'
  AND i."purged_at" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "issue_review_visits" v WHERE v."issue_id" = i."id"
  );
