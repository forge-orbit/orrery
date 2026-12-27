import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  AgentIdentity,
  IssueReviewContext,
  ProjectAccessLevel,
  type IssueActivityDetail,
  type IssueStatus,
} from "@orrery/contract";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  browserSessions,
  humans,
  issueComments,
  issueRequirementsRevisions,
  issueReviewVisits,
  issues,
  projectAccessGrants,
  projectActivity,
  projects,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import { createDb, type Database } from "../../platform/db.ts";
import { migrate } from "../../platform/migrate.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { createProjectsFeature, ProjectsError } from "./index.ts";
import type { WorkActor } from "./service.ts";

let pg: StartedPostgreSqlContainer;
let database: Database;
let service: ReturnType<typeof createProjectsFeature>["service"];

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18").start();
  database = createDb(pg.getConnectionUri());
  await migrate(database.sql, new URL("../../../../../db/migrations", import.meta.url).pathname);
  service = createProjectsFeature({
    db: database.db,
    sessionReader: async () => null,
    agentAuthenticator: async () => null,
    sessionGate: async () => true,
  }).service;
}, 120_000);

afterAll(async () => {
  await database?.sql.end();
  await pg?.stop();
});

afterEach(async () => {
  await database.db.transaction(async (tx) => {
    await tx.execute(sql`delete from issue_review_visits`);
    await tx.execute(sql`delete from issue_requirements_revisions`);
    await tx.execute(sql`delete from project_activity`);
    await tx.execute(sql`delete from issue_comments`);
    await tx.execute(sql`delete from issue_labels`);
    await tx.execute(sql`delete from project_labels`);
    await tx.execute(sql`delete from work_sessions`);
    await tx.execute(sql`delete from runs`);
    await tx.execute(sql`delete from agent_api_keys`);
    await tx.execute(sql`delete from agents`);
    await tx.execute(sql`delete from issues`);
    await tx.execute(sql`delete from project_access_grants`);
    await tx.execute(sql`delete from projects`);
    await tx.execute(sql`delete from workspace_memberships`);
    await tx.execute(sql`delete from workspaces`);
    await tx.execute(sql`delete from browser_sessions`);
    await tx.execute(sql`delete from humans`);
  });
});

async function insertHuman(label: string) {
  const id = randomUUID();
  const suffix = id.replaceAll("-", "").slice(0, 8);
  const [row] = await database.db
    .insert(humans)
    .values({
      id,
      email: `${label}-${suffix}@example.com`,
      handle: `${label}-${suffix}`,
      displayName: label,
      passwordHash: tokenHash(randomUUID()),
      emailVerifiedAt: new Date(),
    })
    .returning();
  if (row === undefined) throw new Error("failed to insert human");
  await database.db.insert(browserSessions).values({
    id: randomUUID(),
    humanId: id,
    tokenHash: tokenHash(randomBytes(24).toString("base64url")),
    createdAt: sql`statement_timestamp()`,
    expiresAt: sql`statement_timestamp() + interval '1 day'`,
  });
  return { id: row.id, email: row.email, handle: row.handle ?? null };
}

function humanActor(human: { id: string; email: string; handle: string | null }): WorkActor {
  return {
    kind: "human",
    account: {
      humanId: human.id,
      email: human.email,
      handle: human.handle ?? undefined,
      isSystemAdministrator: false,
      emailVerifiedAt: new Date(),
    },
  };
}

async function insertWorkspace(owner: { id: string }, name: string) {
  const id = randomUUID();
  await database.db.transaction(async (tx) => {
    await tx.insert(workspaces).values({ id, kind: "shared", name, personalOwnerHumanId: null });
    await tx.insert(workspaceMemberships).values({
      id: randomUUID(),
      workspaceId: id,
      humanId: owner.id,
      isOwner: true,
    });
  });
  return { id, name };
}

async function addMember(workspaceId: string, humanId: string) {
  await database.db.insert(workspaceMemberships).values({
    id: randomUUID(),
    workspaceId,
    humanId,
    isOwner: false,
  });
}

async function insertProject(workspaceId: string, owner: { id: string }, name: string) {
  const id = randomUUID();
  const key = `P${id.replaceAll("-", "").slice(0, 8).toUpperCase()}`;
  await database.db.insert(projects).values({
    id,
    workspaceId,
    name,
    key,
    createdByHumanId: owner.id,
  });
  await database.db.insert(projectAccessGrants).values({
    id: randomUUID(),
    projectId: id,
    humanId: owner.id,
    level: ProjectAccessLevel.enum.manage,
    grantedByHumanId: owner.id,
  });
  return { id, workspaceId, name, key };
}

async function grant(
  projectId: string,
  humanId: string,
  level: ProjectAccessLevel,
  grantedBy: { id: string },
) {
  await database.db.insert(projectAccessGrants).values({
    id: randomUUID(),
    projectId,
    humanId,
    level,
    grantedByHumanId: grantedBy.id,
  });
}

let nextIssueNumber = 1;

/** Direct insert for the backfill fixture: no revision or visit exists yet. */
async function insertLegacyIssue(
  project: { id: string; key: string },
  author: { id: string },
  options: {
    title: string;
    body?: string;
    status?: IssueStatus;
    createdAt?: Date;
    updatedAt: Date;
  },
) {
  const id = randomUUID();
  const number = nextIssueNumber++;
  await database.db.insert(issues).values({
    id,
    projectId: project.id,
    number,
    title: options.title,
    body: options.body ?? "",
    status: options.status ?? "todo",
    priority: "none",
    sortOrder: number,
    createdByHumanId: author.id,
    updatedByHumanId: author.id,
    createdAt: options.createdAt ?? options.updatedAt,
    updatedAt: options.updatedAt,
  });
  return { id, number };
}

async function insertEntryActivity(
  projectId: string,
  issueId: string,
  actor: { id: string },
  input: {
    type: "issue_edited" | "issue_reopened";
    detail: IssueActivityDetail;
    createdAt: Date;
  },
) {
  await database.db.insert(projectActivity).values({
    id: randomUUID(),
    projectId,
    issueId,
    type: input.type,
    actorHumanId: actor.id,
    summary: "Legacy status change",
    detail: input.detail,
    createdAt: input.createdAt,
  });
}

async function kindOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "ok";
  } catch (error) {
    return error instanceof ProjectsError ? error.kind : String(error);
  }
}

async function rejectionText(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    const cause =
      error instanceof Error && "cause" in error
        ? (error as Error & { cause?: unknown }).cause
        : undefined;
    return `${String(error)} ${String(cause)}`;
  }
}

function first<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("expected at least one row");
  return row;
}

async function contextFor(issueId: string, actor: WorkActor) {
  return IssueReviewContext.parse(await service.getIssueReviewContext(actor, issueId));
}

describe("requirements history backfill", () => {
  it("captures one revision and one open visit for issues that predate the tables", async () => {
    const owner = await insertHuman("backfill-owner");
    const workspace = await insertWorkspace(owner, "Backfill");
    const project = await insertProject(workspace.id, owner, "Legacy");
    const enteredAt = new Date("2026-01-02T03:04:05.000Z");
    const issue = await insertLegacyIssue(project, owner, {
      title: "Legacy requirements",
      body: "Written before visits existed.",
      status: "review",
      updatedAt: new Date("2026-01-03T00:00:00Z"),
    });
    const waiting = await insertLegacyIssue(project, owner, {
      title: "Not in review",
      status: "todo",
      updatedAt: new Date("2026-01-03T00:00:00Z"),
    });
    const purged = await insertLegacyIssue(project, owner, {
      title: "Already purged",
      status: "todo",
      updatedAt: new Date("2026-01-03T00:00:00Z"),
    });
    await database.db
      .update(issues)
      .set({
        title: "[deleted]",
        body: "",
        deletedAt: new Date("2026-01-03T00:00:00Z"),
        deletedByHumanId: owner.id,
        purgedAt: new Date("2026-01-03T00:00:00Z"),
      })
      .where(eq(issues.id, purged.id));
    await database.db.insert(projectActivity).values({
      id: randomUUID(),
      projectId: project.id,
      issueId: issue.id,
      type: "issue_review_handoff",
      actorHumanId: owner.id,
      summary: "Handed off before the upgrade",
      createdAt: enteredAt,
    });

    const editedEnteredAt = new Date("2026-01-02T04:00:00.000Z");
    const edited = await insertLegacyIssue(project, owner, {
      title: "Edited into review",
      status: "review",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-05T00:00:00.000Z"),
    });
    await insertEntryActivity(project.id, edited.id, owner, {
      type: "issue_edited",
      detail: {
        kind: "issue_edited",
        changes: [{ kind: "status", from: "in_progress", to: "review" }],
      },
      createdAt: editedEnteredAt,
    });
    await database.db.insert(issueComments).values([
      {
        id: randomUUID(),
        issueId: edited.id,
        body: "Before the entry",
        createdByHumanId: owner.id,
        createdAt: new Date("2026-01-02T03:59:00.000Z"),
      },
      {
        id: randomUUID(),
        issueId: edited.id,
        body: "After the entry",
        createdByHumanId: owner.id,
        createdAt: new Date("2026-01-02T04:01:00.000Z"),
      },
    ]);

    const reopenedEnteredAt = new Date("2026-01-02T05:00:00.000Z");
    const reopened = await insertLegacyIssue(project, owner, {
      title: "Reopened into review",
      status: "review",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-06T00:00:00Z"),
    });
    await insertEntryActivity(project.id, reopened.id, owner, {
      type: "issue_reopened",
      detail: { kind: "issue_reopened", from: "done", to: "review" },
      createdAt: reopenedEnteredAt,
    });
    // A later priority edit must not move the derived entry time.
    await insertEntryActivity(project.id, reopened.id, owner, {
      type: "issue_edited",
      detail: { kind: "issue_edited", changes: [{ kind: "priority", from: "none", to: "high" }] },
      createdAt: new Date("2026-01-02T06:00:00Z"),
    });

    const createdAt = new Date("2026-01-02T07:00:00.000Z");
    const createdInReview = await insertLegacyIssue(project, owner, {
      title: "Created in review",
      status: "review",
      createdAt,
      updatedAt: new Date("2026-01-08T00:00:00Z"),
    });

    const migrationsDir = new URL("../../../../../db/migrations/", import.meta.url);
    const backfillName = (await readdir(migrationsDir)).find((name) =>
      name.endsWith("_backfill_review_visits_and_requirements.sql"),
    );
    if (backfillName === undefined) {
      throw new Error("the review visit backfill migration is missing");
    }
    const backfill = await readFile(new URL(backfillName, migrationsDir), "utf8");
    // Twice proves the backfill is idempotent; the journal runs it once.
    await database.sql.unsafe(backfill);
    await database.sql.unsafe(backfill);

    const revisions = await database.db
      .select()
      .from(issueRequirementsRevisions)
      .where(eq(issueRequirementsRevisions.issueId, issue.id));
    expect(revisions).toHaveLength(1);
    expect(first(revisions)).toMatchObject({
      revision: 1,
      title: "Legacy requirements",
      body: "Written before visits existed.",
      createdByHumanId: null,
      createdByAgentId: null,
    });

    const visits = await database.db
      .select()
      .from(issueReviewVisits)
      .where(eq(issueReviewVisits.issueId, issue.id));
    expect(visits).toHaveLength(1);
    expect(first(visits)).toMatchObject({
      sequence: 1,
      source: "backfill",
      exitReason: null,
      requirementsRevisionId: first(revisions).id,
    });
    expect(first(visits).enteredAt.toISOString()).toBe(enteredAt.toISOString());
    expect(first(visits).discussionBoundaryAt.toISOString()).toBe(enteredAt.toISOString());

    // Only Review issues get a visit; every live issue still gets a revision.
    expect(
      await database.db
        .select()
        .from(issueRequirementsRevisions)
        .where(eq(issueRequirementsRevisions.issueId, waiting.id)),
    ).toHaveLength(1);
    expect(
      await database.db
        .select()
        .from(issueReviewVisits)
        .where(eq(issueReviewVisits.issueId, waiting.id)),
    ).toHaveLength(0);
    expect(
      await database.db
        .select()
        .from(issueRequirementsRevisions)
        .where(eq(issueRequirementsRevisions.issueId, purged.id)),
    ).toHaveLength(0);
    expect(
      await database.db
        .select()
        .from(issueReviewVisits)
        .where(eq(issueReviewVisits.issueId, purged.id)),
    ).toHaveLength(0);

    const context = await contextFor(issue.id, humanActor(owner));
    expect(context.currentRequirements).toMatchObject({
      revision: 1,
      title: "Legacy requirements",
      createdBy: null,
    });
    expect(context.visits).toHaveLength(1);
    expect(context.visits[0]).toMatchObject({
      sequence: 1,
      source: "backfill",
      enteredAt: enteredAt.toISOString(),
      requirementsChanged: false,
    });

    // Manual edits, reopened terminals and created-in-review issues each derive
    // their visit start from the right historical evidence.
    for (const [legacy, expected] of [
      [edited, editedEnteredAt],
      [reopened, reopenedEnteredAt],
      [createdInReview, createdAt],
    ] as const) {
      const [visit] = await database.db
        .select()
        .from(issueReviewVisits)
        .where(eq(issueReviewVisits.issueId, legacy.id));
      expect(visit?.enteredAt.toISOString()).toBe(expected.toISOString());
      expect(visit?.discussionBoundaryAt.toISOString()).toBe(expected.toISOString());
    }

    const editedContext = await contextFor(edited.id, humanActor(owner));
    expect(editedContext.visits[0]).toMatchObject({
      commentsBeforeBoundary: 1,
      newerComments: 1,
      latestCommentAt: "2026-01-02T03:59:00.000Z",
    });
  });
});

describe("requirements revisions", () => {
  it("tracks title and body changes but not labels, priority or comments", async () => {
    const owner = await insertHuman("revision-owner");
    const workspace = await insertWorkspace(owner, "Revisions");
    const project = await insertProject(workspace.id, owner, "Tracking");
    const actor = humanActor(owner);

    const issue = await service.createIssue(actor, project.id, {
      title: "Original title",
      body: "Original body",
    });
    let context = await contextFor(issue.id, actor);
    expect(context.currentRequirements).toMatchObject({
      revision: 1,
      title: "Original title",
      body: "Original body",
    });
    expect(context.currentRequirements.createdBy).toMatchObject({ humanId: owner.id });

    await service.updateIssue(actor, issue.id, { title: "Renamed" });
    await service.updateIssue(actor, issue.id, { body: "Rewritten body" });
    const label = await service.createLabel(actor, project.id, {
      name: "needs-review",
      color: "#336699",
    });
    await service.attachLabel(actor, issue.id, label.id);
    await service.updateIssue(actor, issue.id, { priority: "high" });
    await service.createComment(actor, issue.id, {
      body: "A comment does not change requirements.",
    });

    context = await contextFor(issue.id, actor);
    expect(context.currentRequirements).toMatchObject({
      revision: 3,
      title: "Renamed",
      body: "Rewritten body",
    });
    expect(
      await database.db
        .select()
        .from(issueRequirementsRevisions)
        .where(eq(issueRequirementsRevisions.issueId, issue.id)),
    ).toHaveLength(3);
  });
});

describe("visits to Review", () => {
  it("opens a new visit on every manual entry and keeps each captured revision stable", async () => {
    const owner = await insertHuman("visit-owner");
    const workspace = await insertWorkspace(owner, "Visits");
    const project = await insertProject(workspace.id, owner, "Manual");
    const actor = humanActor(owner);
    const issue = await service.createIssue(actor, project.id, { title: "Ready to review" });
    await service.createComment(actor, issue.id, { body: "First discussion point." });
    await service.createComment(actor, issue.id, { body: "Second discussion point." });

    await service.updateIssue(actor, issue.id, { status: "review" });
    let context = await contextFor(issue.id, actor);
    expect(context.visits).toHaveLength(1);
    expect(context.visitCount).toBe(1);
    expect(context.visits[0]).toMatchObject({
      sequence: 1,
      source: "manual",
      exitedAt: null,
      exitReason: null,
      commentsBeforeBoundary: 2,
      newerComments: 0,
      requirementsChanged: false,
    });
    expect(context.visits[0]?.requirements).toMatchObject({
      revision: 1,
      title: "Ready to review",
    });

    await service.createComment(actor, issue.id, { body: "Discussion after the handoff." });
    context = await contextFor(issue.id, actor);
    expect(context.visits[0]).toMatchObject({ newerComments: 1, commentsBeforeBoundary: 2 });
    // Newer discussion is not a requirements change.
    expect(context.currentRequirements.revision).toBe(1);
    expect(context.visits[0]?.requirements.revision).toBe(1);
    expect(context.visits[0]?.latestCommentAt).not.toBeNull();

    await service.updateIssue(actor, issue.id, { title: "Changed while in review" });
    context = await contextFor(issue.id, actor);
    expect(context.currentRequirements).toMatchObject({
      revision: 2,
      title: "Changed while in review",
    });
    expect(context.visits[0]?.requirements).toMatchObject({
      revision: 1,
      title: "Ready to review",
    });
    expect(context.visits[0]?.requirementsChanged).toBe(true);

    await service.updateIssue(actor, issue.id, { status: "todo" });
    context = await contextFor(issue.id, actor);
    expect(context.visits[0]).toMatchObject({ exitReason: "sent_back" });

    await service.updateIssue(actor, issue.id, { status: "review" });
    context = await contextFor(issue.id, actor);
    expect(context.visits.map((visit) => visit.sequence)).toEqual([2, 1]);
    expect(context.visitCount).toBe(2);
    expect(context.visits[0]).toMatchObject({
      source: "manual",
      exitReason: null,
      commentsBeforeBoundary: 3,
      requirementsChanged: false,
    });
    expect(context.visits[0]?.requirements).toMatchObject({
      revision: 2,
      title: "Changed while in review",
    });

    await service.updateIssue(actor, issue.id, { status: "done" });
    context = await contextFor(issue.id, actor);
    expect(context.visits[0]).toMatchObject({ sequence: 2, exitReason: "accepted" });
    expect(context.visits[1]).toMatchObject({ sequence: 1, exitReason: "sent_back" });
  });

  it("labels agent status edits as handoffs and generic exits as moved", async () => {
    const owner = await insertHuman("agent-entry-owner");
    const workspace = await insertWorkspace(owner, "Agent entry");
    const project = await insertProject(workspace.id, owner, "Agent entry");
    const actor = humanActor(owner);
    const issue = await service.createIssue(actor, project.id, { title: "Agent handoff" });
    const agentId = randomUUID();
    const agentName = `entry-agent-${agentId.slice(0, 8)}`;
    await database.db.insert(agents).values({ id: agentId, humanId: owner.id, name: agentName });
    const identity = AgentIdentity.parse({
      agentId,
      name: agentName,
      humanId: owner.id,
      keyId: randomUUID(),
      workspaceId: workspace.id,
      validity: "never",
      projects: [{ projectId: project.id, projectName: project.name, level: "manage" }],
    });

    await service.updateIssue({ kind: "agent", identity }, issue.id, { status: "review" });
    const context = await service.getIssueReviewContext(actor, issue.id);
    expect(context.visits[0]).toMatchObject({ source: "handoff", exitReason: null });

    await service.updateIssue(actor, issue.id, { status: "backlog" });
    const moved = await contextFor(issue.id, actor);
    expect(moved.visits[0]).toMatchObject({ source: "handoff", exitReason: "moved" });
  });

  it("opens a visit when an issue is created directly in Review", async () => {
    const owner = await insertHuman("create-owner");
    const workspace = await insertWorkspace(owner, "Create");
    const project = await insertProject(workspace.id, owner, "Born in review");
    const actor = humanActor(owner);
    const issue = await service.createIssue(actor, project.id, {
      title: "Started in review",
      status: "review",
    });

    const context = await contextFor(issue.id, actor);
    expect(context.visits).toHaveLength(1);
    expect(context.visits[0]).toMatchObject({
      sequence: 1,
      source: "manual",
      exitReason: null,
      commentsBeforeBoundary: 0,
      newerComments: 0,
      requirementsChanged: false,
    });
  });

  it("records send-back and bulk acceptance as distinct exits", async () => {
    const owner = await insertHuman("decision-owner");
    const workspace = await insertWorkspace(owner, "Decisions");
    const project = await insertProject(workspace.id, owner, "Send back");
    const actor = humanActor(owner);
    const issue = await service.createIssue(actor, project.id, { title: "Decide me" });
    await service.updateIssue(actor, issue.id, { status: "review" });

    await service.sendBackIssue(actor, issue.id, { body: "Please add the missing test." });
    let context = await contextFor(issue.id, actor);
    expect(context.visits[0]?.exitReason).toBe("sent_back");
    expect(context.visits[0]?.exitedAt).not.toBeNull();

    await service.updateIssue(actor, issue.id, { status: "review" });
    await service.acceptReviewQueue(actor, workspace.id, { issueIds: [issue.id] });
    context = await contextFor(issue.id, actor);
    expect(context.visits.map((visit) => visit.exitReason)).toEqual(["accepted", "sent_back"]);
  });

  it("hides retained context in Trash, restores it, and deletes it on purge", async () => {
    const owner = await insertHuman("trash-owner");
    const workspace = await insertWorkspace(owner, "Trash");
    const project = await insertProject(workspace.id, owner, "Context");
    const actor = humanActor(owner);
    const issue = await service.createIssue(actor, project.id, { title: "Review then trash" });
    await service.updateIssue(actor, issue.id, { status: "review" });
    const before = await contextFor(issue.id, actor);

    await service.deleteIssue(actor, issue.id);
    expect(await kindOf(service.getIssueReviewContext(actor, issue.id))).toBe("issue_not_found");
    // Trash keeps the rows for a whole restore.
    expect(
      await database.db
        .select()
        .from(issueReviewVisits)
        .where(eq(issueReviewVisits.issueId, issue.id)),
    ).toHaveLength(1);

    await service.restoreIssue(actor, issue.id);
    const restored = await contextFor(issue.id, actor);
    expect(restored.visits).toHaveLength(1);
    expect(restored.visits[0]?.id).toBe(before.visits[0]?.id);

    await service.deleteIssue(actor, issue.id);
    await service.purgeIssue(actor, issue.id);
    expect(
      await database.db
        .select()
        .from(issueReviewVisits)
        .where(eq(issueReviewVisits.issueId, issue.id)),
    ).toHaveLength(0);
    expect(
      await database.db
        .select()
        .from(issueRequirementsRevisions)
        .where(eq(issueRequirementsRevisions.issueId, issue.id)),
    ).toHaveLength(0);
    expect(await kindOf(service.getIssueReviewContext(actor, issue.id))).toBe("issue_not_found");
  });

  it("follows issue read access and deletes context when the issue row is deleted", async () => {
    const owner = await insertHuman("access-owner");
    const reader = await insertHuman("access-reader");
    const outsider = await insertHuman("access-outsider");
    const workspace = await insertWorkspace(owner, "Access");
    await addMember(workspace.id, reader.id);
    await addMember(workspace.id, outsider.id);
    const project = await insertProject(workspace.id, owner, "Scoped");
    await grant(project.id, reader.id, ProjectAccessLevel.enum.read, owner);
    const actor = humanActor(owner);
    const issue = await service.createIssue(actor, project.id, { title: "Scoped context" });
    await service.updateIssue(actor, issue.id, { status: "review" });

    expect((await contextFor(issue.id, humanActor(reader))).visits).toHaveLength(1);
    expect(await kindOf(service.getIssueReviewContext(humanActor(outsider), issue.id))).toBe(
      "issue_not_found",
    );

    // Workspace deletion deletes activities and comments before the issue
    // rows; the issue foreign keys must take requirements and visits with them.
    await database.db.delete(projectActivity).where(eq(projectActivity.issueId, issue.id));
    await database.db.delete(issues).where(eq(issues.id, issue.id));
    expect(
      await database.db
        .select()
        .from(issueReviewVisits)
        .where(eq(issueReviewVisits.issueId, issue.id)),
    ).toHaveLength(0);
    expect(
      await database.db
        .select()
        .from(issueRequirementsRevisions)
        .where(eq(issueRequirementsRevisions.issueId, issue.id)),
    ).toHaveLength(0);
  });
});

describe("retained context integrity", () => {
  it("rejects direct rewrites of a frozen revision, visit, or cross-issue snapshot", async () => {
    const owner = await insertHuman("integrity-owner");
    const workspace = await insertWorkspace(owner, "Integrity");
    const project = await insertProject(workspace.id, owner, "Frozen");
    const actor = humanActor(owner);
    const issue = await service.createIssue(actor, project.id, { title: "Frozen review" });
    await service.updateIssue(actor, issue.id, { status: "review" });
    const context = await contextFor(issue.id, actor);
    const visit = context.visits[0];
    if (visit === undefined) throw new Error("expected a review visit");
    const other = await service.createIssue(actor, project.id, { title: "Other issue" });
    const otherContext = await contextFor(other.id, actor);
    const target = await service.createIssue(actor, project.id, { title: "Unvisited target" });

    expect(
      await rejectionText(
        database.db
          .update(issueRequirementsRevisions)
          .set({ title: "Tampered snapshot" })
          .where(eq(issueRequirementsRevisions.id, visit.requirements.id)),
      ),
    ).toMatch(/immutable/);
    expect(
      await rejectionText(
        database.db
          .update(issueReviewVisits)
          .set({ discussionBoundaryAt: new Date() })
          .where(eq(issueReviewVisits.id, visit.id)),
      ),
    ).toMatch(/immutable/);
    expect(
      await rejectionText(
        database.db.insert(issueReviewVisits).values({
          id: randomUUID(),
          issueId: target.id,
          sequence: 99,
          requirementsRevisionId: otherContext.currentRequirements.id,
          source: "manual",
          discussionBoundaryAt: new Date(),
        }),
      ),
    ).toMatch(/another issue/);

    // Only the exit pair is mutable.
    await database.db
      .update(issueReviewVisits)
      .set({ exitedAt: new Date(), exitReason: "moved" })
      .where(eq(issueReviewVisits.id, visit.id));
    const closed = await contextFor(issue.id, actor);
    expect(closed.visits[0]?.exitReason).toBe("moved");
  });
});
