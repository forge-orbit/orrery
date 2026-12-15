import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { humans, issues, projects } from "../db/schema.ts";
import { createDb, type Database } from "./db.ts";
import { errorSummary } from "./errors.ts";
import { LockOrderError, lockRows } from "./locks.ts";
import { migrate } from "./migrate.ts";

describe("lockRows on Postgres", () => {
  let pg: StartedPostgreSqlContainer;
  let database: Database;

  beforeAll(async () => {
    pg = await new PostgreSqlContainer("postgres:18").start();
    database = createDb(pg.getConnectionUri());
    const migrationsDir = new URL("../../../../db/migrations", import.meta.url).pathname;
    await migrate(database.sql, migrationsDir);
    await database.sql`
      insert into humans (id, email, handle, password_hash)
      values ('human-lock', 'lock@example.test', 'lock-human', 'x')
    `;
    await database.sql`
      insert into workspaces (id, kind, name, personal_owner_human_id)
      values ('workspace-lock', 'personal', 'Lock Workspace', 'human-lock')
    `;
    await database.sql`
      insert into projects (id, workspace_id, name, key, created_by_human_id)
      values ('project-lock', 'workspace-lock', 'Lock Project', 'LOCK', 'human-lock')
    `;
    await database.sql`
      insert into issues (
        id,
        project_id,
        number,
        title,
        status,
        sort_order,
        created_by_human_id,
        updated_by_human_id
      )
      values
        ('issue-a', 'project-lock', 1, 'Issue A', 'todo', 1, 'human-lock', 'human-lock'),
        ('issue-b', 'project-lock', 2, 'Issue B', 'todo', 2, 'human-lock', 'human-lock')
    `;
  }, 120_000);

  afterAll(async () => {
    await database?.sql.end();
    await pg?.stop();
  });

  it("returns multi-row locks ordered by id ascending", async () => {
    const rows = await database.db.transaction((tx) =>
      lockRows(
        tx,
        tx
          .select({ id: issues.id })
          .from(issues)
          .where(inArray(issues.id, ["issue-b", "issue-a"])),
        issues,
        { strength: "update" },
      ),
    );
    expect(rows.map((row) => row.id)).toEqual(["issue-a", "issue-b"]);
  });

  it("NO KEY UPDATE does not block a concurrent FK KEY SHARE lock", async () => {
    await database.db.transaction(async (tx) => {
      await lockRows(
        tx,
        tx.select({ id: projects.id }).from(projects).where(eq(projects.id, "project-lock")),
        projects,
        { strength: "no key update" },
      );
      const keyShare = await database.db.transaction(async (other) => {
        await other.execute(sql`set local lock_timeout = '250ms'`);
        return other
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, "project-lock"))
          .for("key share");
      });
      expect(keyShare).toEqual([{ id: "project-lock" }]);
    });
  });

  it("UPDATE blocks a concurrent FK KEY SHARE lock", async () => {
    await database.db.transaction(async (tx) => {
      await lockRows(
        tx,
        tx.select({ id: projects.id }).from(projects).where(eq(projects.id, "project-lock")),
        projects,
        { strength: "update" },
      );
      const blocked = await database.db
        .transaction(async (other) => {
          await other.execute(sql`set local lock_timeout = '200ms'`);
          await other
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.id, "project-lock"))
            .for("key share");
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(blocked).toBeDefined();
      expect(errorSummary(blocked)).toMatchObject({ code: "55P03" });
    });
  });

  it("skips locked rows with SKIP LOCKED", async () => {
    const rows = await database.db.transaction(async (tx) => {
      await lockRows(
        tx,
        tx.select({ id: issues.id }).from(issues).where(eq(issues.id, "issue-a")),
        issues,
        { strength: "update" },
      );
      return await database.db.transaction((other) =>
        lockRows(
          other,
          other
            .select({ id: issues.id })
            .from(issues)
            .where(inArray(issues.id, ["issue-a", "issue-b"])),
          issues,
          { strength: "update", skipLocked: true },
        ),
      );
    });
    expect(rows.map((row) => row.id)).toEqual(["issue-b"]);
  });

  it("rejects an out-of-order transaction lock before querying", async () => {
    const caught = await database.db.transaction(async (tx) => {
      await lockRows(
        tx,
        tx.select({ id: issues.id }).from(issues).where(eq(issues.id, "issue-a")),
        issues,
        { strength: "update" },
      );
      try {
        await lockRows(
          tx,
          tx.select({ id: humans.id }).from(humans).where(eq(humans.id, "human-lock")),
          humans,
          { strength: "key share" },
        );
        return undefined;
      } catch (error) {
        return error;
      }
    });
    expect(caught).toBeInstanceOf(LockOrderError);
    expect(caught).toMatchObject({ table: "humans", previousTable: "issues" });
  });
});
