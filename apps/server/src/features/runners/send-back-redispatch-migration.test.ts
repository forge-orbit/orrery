import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "../../platform/db.ts";
import { migrate } from "../../platform/migrate.ts";

const MIGRATIONS = new URL("../../../../../db/migrations", import.meta.url).pathname;
const FIRST_445_MIGRATION = "0104_";

async function stageFiles(staged: string, files: string[]) {
  for (const file of files) {
    await writeFile(join(staged, file), await readFile(join(MIGRATIONS, file), "utf8"));
  }
}

describe("send-back & re-dispatch storage migration upgrade (#445)", () => {
  let pg: StartedPostgreSqlContainer;
  let database: Database;
  let staged: string;
  let migrationRollbackClean = false;

  beforeAll(async () => {
    pg = await new PostgreSqlContainer("postgres:18").start();
    database = createDb(pg.getConnectionUri());
    staged = await mkdtemp(join(tmpdir(), "orrery-fix-queue-migration-"));
    const allMigrations = (await readdir(MIGRATIONS))
      .filter((file) => file.endsWith(".sql"))
      .toSorted();
    const before445 = allMigrations.filter((file) => file < FIRST_445_MIGRATION);
    const from445 = allMigrations.filter((file) => file >= FIRST_445_MIGRATION);

    await stageFiles(staged, before445);
    await migrate(database.sql, staged);

    await database.sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = 'replica'");
      await tx`
        insert into runner_dispatches (
          id, runner_id, workspace_id, project_id, issue_id,
          requested_by_human_id, agent_id, dispatch_attempt_id,
          purpose, state, prompt
        ) values (
          'existing-dispatch', 'existing-runner', 'existing-workspace',
          'existing-project', 'existing-issue', 'existing-human',
          'existing-agent', 'existing-attempt', 'implementation', 'pending',
          'existing instructions'
        )
      `;
      await tx`
        insert into runner_commands (
          id, runner_id, dispatch_id, dispatch_attempt_id, seq, kind, payload,
          created_at, expires_at
        ) values (
          'existing-command', 'existing-runner', 'existing-dispatch',
          'existing-attempt', 1, 'dispatch',
          ${JSON.stringify({
            dispatchId: "existing-dispatch",
            dispatchAttemptId: "existing-attempt",
            issueId: "existing-issue",
            projectId: "existing-project",
            workspaceId: "existing-workspace",
            agentId: "existing-agent",
            purpose: "implementation",
          })}::jsonb,
          statement_timestamp(), statement_timestamp() + interval '1 hour'
        )
      `;
    });

    await stageFiles(staged, from445);
    const migrationBody = await readFile(join(staged, from445[0]!), "utf8");
    let rollbackError = "";
    try {
      await database.sql.begin(async (tx) => {
        await tx.unsafe(migrationBody);
        throw new Error("intentional migration rollback");
      });
    } catch (error) {
      rollbackError = String(error);
    }
    const rolledBack = await database.sql<{ links: string | null; operations: string | null }[]>`
      select to_regclass('fix_dispatch_links')::text as links,
             to_regclass('fix_queue_operations')::text as operations
    `;
    const preservedAfterRollback = await database.sql<{ id: string }[]>`
      select id from runner_dispatches where id = 'existing-dispatch'
    `;
    migrationRollbackClean =
      rollbackError.includes("intentional migration rollback") &&
      rolledBack[0]?.links === null &&
      rolledBack[0]?.operations === null &&
      preservedAfterRollback.length === 1;
    await migrate(database.sql, staged);
  }, 180_000);

  afterAll(async () => {
    await database?.sql.end();
    await pg?.stop();
    if (staged !== undefined) await rm(staged, { recursive: true, force: true });
  });

  it("rolls back a failed migration transaction without losing existing dispatches", async () => {
    expect(migrationRollbackClean).toBe(true);
  });

  it("preserves existing dispatches and commands after the additive upgrade", async () => {
    const dispatches = await database.sql<
      { id: string; state: string; prompt: string }[]
    >`select id, state, prompt from runner_dispatches where id = 'existing-dispatch'`;
    expect(dispatches).toEqual([
      { id: "existing-dispatch", state: "pending", prompt: "existing instructions" },
    ]);
    const commands = await database.sql<
      { id: string; kind: string; payload: Record<string, unknown> }[]
    >`select id, kind, payload from runner_commands where id = 'existing-command'`;
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ id: "existing-command", kind: "dispatch" });
    const links = await database.sql`select * from fix_dispatch_links`;
    expect(links).toEqual([]);
    const operations = await database.sql`select * from fix_queue_operations`;
    expect(operations).toEqual([]);
  });

  it("enforces fix link commit shape, distinct base and unique confirmation while retry may reuse the comment", async () => {
    const insertLink = (
      id: string,
      confirmation: string,
      comment: string,
      start: string,
      base: string | null,
    ) =>
      database.sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = 'replica'");
        await tx`
          insert into fix_dispatch_links (
            dispatch_id, workspace_id, project_id, issue_id,
            confirmation_id, comment_id, start_commit, original_base_commit
          ) values (
            ${id}, 'existing-workspace', 'existing-project', 'existing-issue',
            ${confirmation}, ${comment}, ${start}, ${base}
          )
        `;
      });

    await expect(insertLink("link-1", "confirm-1", "comment-1", "not-a-sha", null)).rejects.toThrow(
      /fix_dispatch_links_commit_format/,
    );
    await expect(
      insertLink("link-1", "confirm-1", "comment-1", "b".repeat(40), "b".repeat(40)),
    ).rejects.toThrow(/fix_dispatch_links_base_distinct/);

    await insertLink("link-1", "confirm-1", "comment-1", "b".repeat(40), "a".repeat(40));
    await expect(
      insertLink("link-2", "confirm-1", "comment-2", "c".repeat(40), null),
    ).rejects.toThrow(/one_fix_dispatch_per_confirmation/);
    // Retrying a Backlog fix reuses the original feedback comment under a
    // fresh confirmation and Dispatch, so the comment link is not unique.
    await insertLink("link-2", "confirm-2", "comment-1", "c".repeat(40), null);

    await database.sql`delete from fix_dispatch_links`;
  });

  it("enforces operation identity scoping and unique confirmation/dispatch", async () => {
    const insertOperation = (
      human: string,
      issue: string,
      operation: string,
      confirmation: string,
      comment: string,
      dispatch: string,
      hash = "1".repeat(64),
    ) =>
      database.sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = 'replica'");
        await tx`
          insert into fix_queue_operations (
            human_id, issue_id, operation_id, request_hash,
            confirmation_id, comment_id, dispatch_id, result
          ) values (
            ${human}, ${issue}, ${operation}, ${hash},
            ${confirmation}, ${comment}, ${dispatch}, '{}'::jsonb
          )
        `;
      });

    await expect(
      insertOperation("h1", "i1", "op-1", "c1", "m1", "d1", "not-a-hash"),
    ).rejects.toThrow(/fix_queue_operations_request_hash_format/);
    await insertOperation("h1", "i1", "op-1", "c1", "m1", "d1");
    await expect(insertOperation("h1", "i1", "op-1", "c2", "m2", "d2")).rejects.toThrow(
      /fix_queue_operations_human_id_issue_id_operation_id_pk/,
    );
    await expect(insertOperation("h1", "i2", "op-1", "c1", "m2", "d2")).rejects.toThrow(
      /one_fix_queue_operation_per_confirmation/,
    );
    // Same operation ID is independent for another human, with its own dispatch
    // and confirmation.
    await insertOperation("h2", "i1", "op-1", "c3", "m3", "d3");
    await expect(insertOperation("h3", "i3", "op-2", "c4", "m4", "d1")).rejects.toThrow(
      /one_fix_queue_operation_per_dispatch/,
    );
    await database.sql`delete from fix_queue_operations`;
  });

  it("validates fix Dispatch command payload independently of prompt and keeps old dispatch payloads valid", async () => {
    const insertCommand = (id: string, seq: number, payload: unknown) =>
      database.sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = 'replica'");
        await tx`
          insert into runner_commands (
            id, runner_id, dispatch_id, dispatch_attempt_id, seq, kind, payload,
            created_at, expires_at
          ) values (
            ${id}, 'existing-runner', 'existing-dispatch', 'existing-attempt',
            ${seq}, 'dispatch', ${JSON.stringify(payload)}::jsonb,
            statement_timestamp(), statement_timestamp() + interval '1 hour'
          )
        `;
      });
    const basePayload = {
      dispatchId: "existing-dispatch",
      dispatchAttemptId: "existing-attempt",
      issueId: "existing-issue",
      projectId: "existing-project",
      workspaceId: "existing-workspace",
      agentId: "existing-agent",
      purpose: "implementation",
    };
    await expect(
      insertCommand("missing-feedback", 2, {
        ...basePayload,
        fix: {
          commentId: "comment-1",
          confirmationId: "confirm-1",
          startCommit: "b".repeat(40),
          originalBaseCommit: null,
        },
      }),
    ).rejects.toThrow(/runner_commands_fix_dispatch_payload/);
    await expect(
      insertCommand("bad-fix-sha", 2, {
        ...basePayload,
        feedback: "Full feedback",
        fix: {
          commentId: "comment-1",
          confirmationId: "confirm-1",
          startCommit: "bad",
          originalBaseCommit: null,
        },
      }),
    ).rejects.toThrow(/runner_commands_fix_dispatch_payload/);
    await insertCommand("valid-fix-payload", 2, {
      ...basePayload,
      prompt: "Optional instructions",
      feedback: "Full feedback",
      fix: {
        commentId: "comment-1",
        confirmationId: "confirm-1",
        startCommit: "b".repeat(40),
        originalBaseCommit: "a".repeat(40),
      },
    });
    // A repeated insert under the same command id rolls back cleanly.
    await expect(
      database.sql.begin(async (tx) => {
        await tx`
          insert into runner_commands (
            id, runner_id, dispatch_id, dispatch_attempt_id, seq, kind, payload,
            created_at, expires_at
          ) values (
            'valid-fix-payload', 'existing-runner', 'existing-dispatch',
            'existing-attempt', 3, 'dispatch', '{}'::jsonb,
            statement_timestamp(), statement_timestamp() + interval '1 hour'
          )
        `;
      }),
    ).rejects.toThrow(/runner_commands_pkey/);
    const rows = await database.sql<{ id: string }[]>`
      select id from runner_commands where id = 'valid-fix-payload'
    `;
    expect(rows).toHaveLength(1);
  });
});
