DROP INDEX "one_agent_name_per_human";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "one_agent_name_per_human" ON "agents" USING btree ("human_id","name") WHERE "agents"."deleted_at" is null;