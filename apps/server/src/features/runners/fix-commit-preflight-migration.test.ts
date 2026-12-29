import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "../../platform/db.ts";
import { migrate } from "../../platform/migrate.ts";

const MIGRATIONS = new URL("../../../../../db/migrations", import.meta.url).pathname;
const FIRST_443_MIGRATION = "0100_";

async function stageFiles(staged: string, files: string[]) {
  for (const file of files) {
    await writeFile(join(staged, file), await readFile(join(MIGRATIONS, file), "utf8"));
  }
}

describe("fix-commit preflight migration upgrade (#443)", () => {
  let pg: StartedPostgreSqlContainer;
  let database: Database;
  let staged: string;
  let existingIssueId: string;
  let existingVisitId: string;
  let existingRevId: string;

  beforeAll(async () => {
    pg = await new PostgreSqlContainer("postgres:18").start();
    database = createDb(pg.getConnectionUri());
    staged = await mkdtemp(join(tmpdir(), "orrery-fix-commit-migration-"));
    const allMigrations = (await readdir(MIGRATIONS))
      .filter((file) => file.endsWith(".sql"))
      .toSorted();
    const before443 = allMigrations.filter((file) => file < FIRST_443_MIGRATION);
    const from443 = allMigrations.filter((file) => file >= FIRST_443_MIGRATION);

    await stageFiles(staged, before443);
    await migrate(database.sql, staged);

    existingIssueId = randomUUID();
    existingVisitId = randomUUID();
    existingRevId = randomUUID();
    await database.sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = 'replica'");
      const actorId = randomUUID();
      await tx`
        insert into issues (
          id, project_id, number, title, status, sort_order,
          created_by_human_id, updated_by_human_id
        ) values (
          ${existingIssueId}, ${randomUUID()}, 1, 'Pre-443 issue', 'review', 0,
          ${actorId}, ${actorId}
        )
      `;
      await tx`
        insert into issue_review_visits (
          id, issue_id, sequence, source, requirements_revision_id, discussion_boundary_at
        ) values (
          ${existingVisitId}, ${existingIssueId}, 1, 'manual', ${existingRevId}, statement_timestamp()
        )
      `;
      await tx`
        insert into issue_requirements_revisions (
          id, issue_id, revision, title, body
        ) values (
          ${existingRevId}, ${existingIssueId}, 1, 'Pre-443 title', 'Pre-443 body'
        )
      `;
    });

    await stageFiles(staged, from443);
    await migrate(database.sql, staged);
  }, 180_000);

  afterAll(async () => {
    await database?.sql.end();
    await pg?.stop();
    await rm(staged, { recursive: true, force: true });
  });

  it("preserves pre-443 issues, visits and requirements revisions after additive upgrade", async () => {
    const issues = await database.sql<{ id: string; title: string; status: string }[]>`
      select id, title, status from issues where id = ${existingIssueId}
    `;
    expect(issues).toEqual([{ id: existingIssueId, title: "Pre-443 issue", status: "review" }]);

    const visits = await database.sql<{ id: string; issue_id: string }[]>`
      select id, issue_id from issue_review_visits where id = ${existingVisitId}
    `;
    expect(visits).toEqual([{ id: existingVisitId, issue_id: existingIssueId }]);
  });

  it("enforces expected review attempt pairing and commit format on new rows", async () => {
    await expect(
      database.sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = 'replica'");
        await tx`
          insert into fix_commit_preflights (
            id, workspace_id, project_id, issue_id, review_visit_id,
            requirements_revision_id, expected_review_dispatch_id, expected_review_attempt_id,
            runner_id, agent_id, requested_by_human_id, source, state, revision_input
          ) values (
            ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, ${existingIssueId},
            ${existingVisitId}, ${existingRevId}, ${randomUUID()}, null,
            ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, 'manual', 'pending', 'main'
          )
        `;
      }),
    ).rejects.toThrow(/fix_commit_preflights_expected_review_pair/);

    await expect(
      database.sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = 'replica'");
        await tx`
          insert into fix_commit_preflights (
            id, workspace_id, project_id, issue_id, review_visit_id,
            requirements_revision_id, runner_id, agent_id, requested_by_human_id,
            source, state, revision_input, resolved_commit, resolved_at
          ) values (
            ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, ${existingIssueId},
            ${existingVisitId}, ${existingRevId}, ${randomUUID()}, ${randomUUID()},
            ${randomUUID()}, 'manual', 'resolved', 'main', 'not-a-sha', statement_timestamp()
          )
        `;
      }),
    ).rejects.toThrow(/fix_commit_preflights_commit_format/);
  });
});
