-- Existing projects keep pre-upgrade behavior (agent issues omitting status
-- still land in 'todo') so live MCP workflows do not silently change on upgrade.
-- New projects take the schema default 'backlog' for safe agent intake.
UPDATE "projects" SET "agent_intake_status" = 'todo';--> statement-breakpoint
