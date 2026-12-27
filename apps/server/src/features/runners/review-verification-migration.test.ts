import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "../../platform/db.ts";
import { migrate } from "../../platform/migrate.ts";

const MIGRATIONS = new URL("../../../../../db/migrations", import.meta.url).pathname;
const isVerificationMigration = (file: string) =>
  file.startsWith("0094_") ||
  file.startsWith("0095_") ||
  file.startsWith("0096_") ||
  file.startsWith("0097_") ||
  file.startsWith("0098_");

async function stageUnless(staged: string, skip: (file: string) => boolean) {
  for (const file of await readdir(MIGRATIONS)) {
    if (!file.endsWith(".sql") || skip(file)) continue;
    await writeFile(join(staged, file), await readFile(join(MIGRATIONS, file), "utf8"));
  }
}

describe("review verification migration backfill (#417)", () => {
  let pg: StartedPostgreSqlContainer;
  let database: Database;
  let staged: string;

  beforeAll(async () => {
    pg = await new PostgreSqlContainer("postgres:18").start();
    database = createDb(pg.getConnectionUri());
    staged = await mkdtemp(join(tmpdir(), "orrery-review-verification-migration-"));
    await stageUnless(staged, isVerificationMigration);
    await migrate(database.sql, staged);

    const contextId = randomUUID();
    const reportId = randomUUID();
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
          statement_timestamp(), ${"1".repeat(40)}, ${"2".repeat(40)}, 'verify'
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
          ${randomUUID()}, 1, 'Legacy requirements', 'Legacy body', statement_timestamp(),
          ${"1".repeat(40)}, ${"2".repeat(40)}, 'verify', 'recommend_approval',
          'Legacy verification report', '[]'::jsonb, '[]'::jsonb,
          ${JSON.stringify([
            {
              id: "legacy-unit",
              label: "Legacy unit tests",
              status: "passed",
              durationMs: 4,
              timedOut: false,
              outputExceeded: false,
              processLimitExceeded: false,
            },
          ])}::jsonb,
          ${randomUUID()}, 'Legacy reviewer'
        )
      `;
    });

    await stageUnless(staged, (file) => !isVerificationMigration(file));
    await migrate(database.sql, staged);
  }, 180_000);

  afterAll(async () => {
    await database?.sql.end();
    await pg?.stop();
    await rm(staged, { recursive: true, force: true });
  });

  it("backfills pre-existing verify rows from observed checks before adding constraints", async () => {
    const contexts = await database.sql<{ check_ids: string[]; catalog_revision: string | null }[]>`
      select check_ids, catalog_revision from review_attempt_contexts where mode = 'verify'
    `;
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.check_ids).toEqual(["legacy-unit"]);
    expect(contexts[0]?.catalog_revision).toBeNull();

    const reports = await database.sql<{ check_ids: string[] }[]>`
      select check_ids from review_reports where mode = 'verify'
    `;
    expect(reports[0]?.check_ids).toEqual(["legacy-unit"]);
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
