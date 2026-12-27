import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "../../platform/db.ts";
import { migrate } from "../../platform/migrate.ts";

const MIGRATIONS = new URL("../../../../../db/migrations", import.meta.url).pathname;
const FIRST_417_MIGRATION = "0094_";

async function stageFiles(staged: string, files: string[]) {
  for (const file of files) {
    await writeFile(join(staged, file), await readFile(join(MIGRATIONS, file), "utf8"));
  }
}

describe("review verification migration upgrade (#417)", () => {
  let pg: StartedPostgreSqlContainer;
  let database: Database;
  let staged: string;
  let contextId: string;
  let reportId: string;

  beforeAll(async () => {
    pg = await new PostgreSqlContainer("postgres:18").start();
    database = createDb(pg.getConnectionUri());
    staged = await mkdtemp(join(tmpdir(), "orrery-review-verification-migration-"));
    const allMigrations = (await readdir(MIGRATIONS))
      .filter((file) => file.endsWith(".sql"))
      .toSorted();
    const before417 = allMigrations.filter((file) => file < FIRST_417_MIGRATION);
    const from417 = allMigrations.filter((file) => file >= FIRST_417_MIGRATION);

    await stageFiles(staged, before417);
    await migrate(database.sql, staged);

    contextId = randomUUID();
    reportId = randomUUID();
    const dispatchId = randomUUID();
    const issueId = randomUUID();
    await database.sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = 'replica'");
      await tx`
        insert into review_attempt_contexts (
          id, dispatch_id, issue_id, review_visit_id, requirements_revision_id,
          discussion_cutoff_at, base_sha, head_sha, mode
        ) values (
          ${contextId}, ${dispatchId}, ${issueId}, ${randomUUID()}, ${randomUUID()},
          statement_timestamp(), ${"1".repeat(40)}, ${"2".repeat(40)}, 'inspect'
        )
      `;
      await tx`
        insert into review_reports (
          id, issue_id, dispatch_id, work_session_id, review_visit_id,
          requirements_revision_id, requirements_revision, requirements_title,
          requirements_body, discussion_cutoff_at, base_sha, head_sha, mode,
          recommendation, summary, limitations, findings, observed_checks,
          reviewer_agent_id, reviewer_agent_name
        ) values (
          ${reportId}, ${issueId}, ${dispatchId}, ${randomUUID()}, ${randomUUID()},
          ${randomUUID()}, 1, 'Pre-417 requirements', 'Pre-417 body', statement_timestamp(),
          ${"1".repeat(40)}, ${"2".repeat(40)}, 'inspect', 'recommend_approval',
          'Pre-417 inspection report', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb,
          ${randomUUID()}, 'Pre-417 reviewer'
        )
      `;
    });

    await stageFiles(staged, from417);
    await migrate(database.sql, staged);
  }, 180_000);

  afterAll(async () => {
    await database?.sql.end();
    await pg?.stop();
    await rm(staged, { recursive: true, force: true });
  });

  it("upgrades pre-417 inspection rows with empty checks and no catalog revision", async () => {
    const contexts = await database.sql<
      { id: string; mode: string; check_ids: string[]; catalog_revision: string | null }[]
    >`
      select id, mode, check_ids, catalog_revision from review_attempt_contexts
      where id = ${contextId}
    `;
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({
      mode: "inspect",
      check_ids: [],
      catalog_revision: null,
    });

    const reports = await database.sql<
      { id: string; mode: string; check_ids: string[]; summary: string }[]
    >`
      select id, mode, check_ids, summary from review_reports where id = ${reportId}
    `;
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      mode: "inspect",
      check_ids: [],
      summary: "Pre-417 inspection report",
    });
  });

  it("still rejects new verify rows with an empty check selection", async () => {
    await expect(
      database.sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = 'replica'");
        await tx`
          insert into review_attempt_contexts (
            id, dispatch_id, issue_id, review_visit_id, requirements_revision_id,
            discussion_cutoff_at, base_sha, head_sha, mode, check_ids
          ) values (
            ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, ${randomUUID()},
            statement_timestamp(), ${"1".repeat(40)}, ${"2".repeat(40)}, 'verify', '{}'::text[]
          )
        `;
      }),
    ).rejects.toThrow(/review_attempt_contexts_check_ids/);
  });
});
