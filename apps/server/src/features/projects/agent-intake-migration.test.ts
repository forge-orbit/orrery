import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "../../platform/db.ts";
import { rootCause } from "../../platform/errors.ts";
import { migrate } from "../../platform/migrate.ts";

const MIGRATIONS = new URL("../../../../../db/migrations", import.meta.url).pathname;

const isAgentIntakeMigration = (file: string) =>
  file.startsWith("0072_") || file.startsWith("0073_");

async function stageUnless(staged: string, skip: (file: string) => boolean) {
  for (const file of await readdir(MIGRATIONS)) {
    if (!file.endsWith(".sql") || skip(file)) continue;
    await writeFile(join(staged, file), await readFile(join(MIGRATIONS, file), "utf8"));
  }
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => {
      throw new Error("expected the write to be rejected");
    },
    (cause: unknown) => cause,
  );
  return rootCause(error)?.message ?? String(error);
}

describe("agent intake status migration", () => {
  let pg: StartedPostgreSqlContainer;
  let database: Database;
  let staged: string;

  beforeAll(async () => {
    pg = await new PostgreSqlContainer("postgres:18").start();
    database = createDb(pg.getConnectionUri());
    staged = await mkdtemp(join(tmpdir(), "orrery-agent-intake-migration-"));
    await stageUnless(staged, isAgentIntakeMigration);
    await migrate(database.sql, staged);
  }, 120_000);

  afterAll(async () => {
    await database?.sql.end();
    await pg?.stop();
    await rm(staged, { recursive: true, force: true });
  });

  it("backfills existing projects to todo and defaults new projects to backlog", async () => {
    const humanId = randomUUID();
    const workspaceId = randomUUID();
    const legacyProjectId = randomUUID();
    await database.sql`insert into humans (id, email, password_hash) values (${humanId}, ${`legacy-${humanId}@example.com`}, 'scrypt$anything')`;
    await database.sql`insert into workspaces (id, kind, name, personal_owner_human_id) values (${workspaceId}, 'personal', ${`Legacy ${workspaceId}`}, ${humanId})`;
    await database.sql`
        insert into projects (id, workspace_id, name, key, created_by_human_id)
        values (${legacyProjectId}, ${workspaceId}, 'Legacy project', 'LEG', ${humanId})
      `;

    await stageUnless(staged, (file) => !isAgentIntakeMigration(file));
    await migrate(database.sql, staged);

    const [existing] = await database.sql<{ agent_intake_status: string }[]>`
        select agent_intake_status from projects where id = ${legacyProjectId}
      `;
    expect(existing?.agent_intake_status).toBe("todo");

    const newProjectId = randomUUID();
    const [created] = await database.sql<{ agent_intake_status: string }[]>`
        insert into projects (id, workspace_id, name, key, created_by_human_id)
        values (${newProjectId}, ${workspaceId}, 'New project', 'NEW', ${humanId})
        returning agent_intake_status
      `;
    expect(created?.agent_intake_status).toBe("backlog");

    const [constraint] = await database.sql<{ conname: string }[]>`
        select conname from pg_constraint
        where conrelid = 'projects'::regclass and conname = 'projects_agent_intake_status'
      `;
    expect(constraint?.conname).toBe("projects_agent_intake_status");

    await expect(
      rejection(
        database.sql`update projects set agent_intake_status = 'invalid' where id = ${newProjectId}`,
      ),
    ).resolves.toMatch(/projects_agent_intake_status/);
  }, 120_000);
});
