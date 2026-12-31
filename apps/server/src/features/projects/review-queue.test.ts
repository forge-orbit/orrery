import { randomBytes, randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  AcceptReviewQueueResponse,
  Issue,
  IssueCommentsResponse,
  IssueReviewContext,
  Problem,
  ProjectAccessLevel,
  ReviewQueueResponse,
  type IssueStatus,
} from "@orrery/contract";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import {
  agentApiKeyProjects,
  agentApiKeys,
  agents,
  browserSessions,
  humans,
  issueComments,
  issueLabels,
  issueRequirementsRevisions,
  issueReviewVisits,
  issues,
  notifications,
  projectAccessGrants,
  projectActivity,
  projectLabels,
  projects,
  runnerDispatches,
  runs,
  webhookDeliveries,
  webhooks,
  workSessions,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import { createDb, type Database } from "../../platform/db.ts";
import { createApp } from "../../platform/http.ts";
import { createLogger } from "../../platform/log.ts";
import { migrate } from "../../platform/migrate.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { createAccountsFeature } from "../accounts/index.ts";
import { createAgentsFeature } from "../agents/index.ts";
import { createNotificationsFeature } from "../notifications/index.ts";
import { createWebhooksFeature } from "../webhooks/index.ts";
import { createProjectsFeature, projectAccessAtLeast } from "./index.ts";
import type { ProjectsService, WorkActor } from "./service.ts";

const SETUP_SECRET = "correct horse battery staple review queue";
const PUBLIC_URL = "http://orrery.test";
const WEBHOOK_KEY = Buffer.from("review-queue-webhook-key-000000");
const silentLogger = createLogger("error");

let pg: StartedPostgreSqlContainer;
let database: Database;
let app: Hono;
let service: ProjectsService;

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18").start();
  database = createDb(pg.getConnectionUri());
  const migrationsDir = new URL("../../../../../db/migrations", import.meta.url).pathname;
  await migrate(database.sql, migrationsDir);

  const accounts = createAccountsFeature({
    db: database.db,
    setupSecret: SETUP_SECRET,
    publicUrl: PUBLIC_URL,
  });
  let agentsFeature: ReturnType<typeof createAgentsFeature> | undefined;
  let notificationsFeature: ReturnType<typeof createNotificationsFeature> | undefined;
  const projectsFeature = createProjectsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    agentAuthenticator: (request) => {
      if (agentsFeature === undefined) throw new Error("agents feature is not wired");
      return agentsFeature.authenticator(request);
    },
    sessionGate: async () => true,
    onActivity: (tx, activityId) => webhooksFeature.enqueueForActivity(tx, activityId),
    notifyActivity: (tx, input) => {
      if (notificationsFeature === undefined) throw new Error("notifications feature is not wired");
      return notificationsFeature.notifyActivity(tx, input);
    },
  });
  agentsFeature = createAgentsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    projectAccessCeiling: (tx, workspaceId, humanId, projectIds) =>
      projectsFeature.projectAccessCeiling(tx, workspaceId, humanId, projectIds),
    projectAccessAtLeast,
  });
  notificationsFeature = createNotificationsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    authenticate: agentsFeature.authenticator,
    log: silentLogger,
  });
  const webhooksFeature = createWebhooksFeature({
    db: database.db,
    encryptionKey: WEBHOOK_KEY,
    allowPrivateUrls: true,
    log: silentLogger,
    sessionReader: accounts.sessionReader,
    authenticate: agentsFeature.authenticator,
  });
  service = projectsFeature.service;
  app = createApp({
    features: [accounts, projectsFeature, agentsFeature, notificationsFeature],
    publicUrl: PUBLIC_URL,
    log: silentLogger,
  });
}, 120_000);

afterAll(async () => {
  await database?.sql.end();
  await pg?.stop();
});

afterEach(async () => {
  await database.db.transaction(async (tx) => {
    await tx.execute(sql`delete from notifications`);
    await tx.execute(sql`delete from webhook_deliveries`);
    await tx.execute(sql`delete from webhooks`);
    await tx.execute(sql`delete from project_activity`);
    await tx.execute(sql`delete from issue_comments`);
    await tx.execute(sql`delete from issue_labels`);
    await tx.execute(sql`delete from project_labels`);
    await tx.execute(sql`delete from work_sessions`);
    await tx.execute(sql`delete from runs`);
    await tx.execute(sql`delete from agent_api_key_projects`);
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

async function insertHuman(label: string, handle?: string) {
  const id = randomUUID();
  const suffix = id.replaceAll("-", "").slice(0, 8);
  const normalizedLabel = label.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");
  const handleValue = handle ?? `${normalizedLabel}-${suffix}`;
  const [row] = await database.db
    .insert(humans)
    .values({
      id,
      email: `${normalizedLabel}-${suffix}@example.com`,
      handle: handleValue,
      displayName: label,
      passwordHash: tokenHash(randomUUID()),
      emailVerifiedAt: new Date(),
    })
    .returning();
  if (row === undefined) throw new Error("failed to insert human");
  const token = randomBytes(24).toString("base64url");
  await database.db.insert(browserSessions).values({
    id: randomUUID(),
    humanId: id,
    tokenHash: tokenHash(token),
    createdAt: sql`statement_timestamp()`,
    expiresAt: sql`statement_timestamp() + interval '1 day'`,
  });
  return {
    id: row.id,
    email: row.email,
    handle: handleValue,
    cookie: `orrery_session=${token}`,
  };
}

async function insertWorkspace(owner: { id: string }, name: string) {
  const id = randomUUID();
  await database.db.transaction(async (tx) => {
    await tx.insert(workspaces).values({
      id,
      kind: "shared",
      name,
      personalOwnerHumanId: null,
    });
    await tx.insert(workspaceMemberships).values({
      id: randomUUID(),
      workspaceId: id,
      humanId: owner.id,
      isOwner: true,
    });
  });
  return { id, name };
}

async function addMember(
  workspaceId: string,
  humanId: string,
  options: { isOwner?: boolean; suspendedAt?: Date | null } = {},
) {
  await database.db.insert(workspaceMemberships).values({
    id: randomUUID(),
    workspaceId,
    humanId,
    isOwner: options.isOwner ?? false,
    suspendedAt: options.suspendedAt ?? null,
  });
}

async function insertProject(
  workspaceId: string,
  createdBy: { id: string },
  name: string,
  options: { deleted?: boolean } = {},
) {
  const id = randomUUID();
  const key = `P${id.replaceAll("-", "").slice(0, 8).toUpperCase()}`;
  await database.db.insert(projects).values({
    id,
    workspaceId,
    name,
    key,
    createdByHumanId: createdBy.id,
    deletedAt: options.deleted === true ? new Date() : null,
    deletedByHumanId: options.deleted === true ? createdBy.id : null,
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

async function insertIssue(
  project: { id: string; workspaceId: string; name: string; key: string },
  author: { id: string },
  options: {
    title?: string;
    status?: IssueStatus;
    priority?: "urgent" | "high" | "medium" | "low" | "none";
    assignee?: { id: string } | null;
    needsInput?: boolean;
    deleted?: boolean;
    updatedAt?: Date;
    body?: string;
  } = {},
) {
  const id = randomUUID();
  const number = nextIssueNumber++;
  const status = options.status ?? "todo";
  await database.db.insert(issues).values({
    id,
    projectId: project.id,
    number,
    title: options.title ?? `Issue ${number}`,
    body: options.body ?? "",
    status,
    priority: options.priority ?? "none",
    sortOrder: number,
    needsInput: options.needsInput ?? false,
    assigneeHumanId: options.assignee?.id ?? null,
    createdByHumanId: author.id,
    updatedByHumanId: author.id,
    createdAt: options.updatedAt ?? new Date(),
    updatedAt: options.updatedAt ?? new Date(),
    deletedAt: options.deleted === true ? new Date() : null,
    deletedByHumanId: options.deleted === true ? author.id : null,
  });
  return { ...project, id, number, title: options.title ?? `Issue ${number}` };
}

async function insertIssueLabel(projectId: string, issueId: string, createdBy: { id: string }) {
  const labelId = randomUUID();
  await database.db.insert(projectLabels).values({
    id: labelId,
    projectId,
    name: "needs-tests",
    color: "#3b74d6",
    createdByHumanId: createdBy.id,
  });
  await database.db.insert(issueLabels).values({ issueId, labelId });
  return { id: labelId, name: "needs-tests", color: "#3b74d6" };
}

async function insertActivity(
  projectId: string,
  issueId: string,
  type: "issue_review_handoff",
  actor: { humanId?: string; agentId?: string },
  createdAt: Date,
) {
  const id = randomUUID();
  await database.db.insert(projectActivity).values({
    id,
    projectId,
    issueId,
    type,
    actorHumanId: actor.humanId ?? null,
    actorAgentId: actor.agentId ?? null,
    summary: "Handed off for review",
    createdAt,
  });
}

async function insertAgent(owner: { id: string }, workspaceId: string, projectId: string) {
  const agentId = randomUUID();
  const name = `agent-${agentId.slice(0, 8)}`;
  await database.db.insert(agents).values({ id: agentId, humanId: owner.id, name });
  const keyId = randomUUID();
  const secret = `orrery_agent_${randomBytes(12).toString("base64url")}`;
  await database.db.insert(agentApiKeys).values({
    id: keyId,
    agentId,
    workspaceId,
    createdByHumanId: owner.id,
    validity: "never",
    tokenHash: tokenHash(secret),
    createdAt: sql`statement_timestamp()`,
  });
  await database.db.insert(agentApiKeyProjects).values({
    id: randomUUID(),
    keyId,
    projectId,
    level: "contribute",
  });
  return { agentId, name, keyId, secret };
}

async function insertWebhook(workspaceId: string, createdBy: { id: string }) {
  const id = randomUUID();
  await database.db.insert(webhooks).values({
    id,
    workspaceId,
    url: "https://example.com/hook",
    secretEncrypted: "encrypted-secret",
    allProjects: true,
    allEvents: true,
    createdByHumanId: createdBy.id,
    updatedByHumanId: createdBy.id,
  });
  return id;
}

function requestJson(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string;
    bearer?: string;
  } = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  if (options.bearer !== undefined) headers.authorization = `Bearer ${options.bearer}`;
  return app.request(path, {
    method: options.method ?? "GET",
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

async function expectProblem(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toBe("application/problem+json");
  const problem = Problem.parse(await res.json());
  expect(problem).toMatchObject({ status, code });
  return problem;
}

function humanActor(human: { id: string; email: string }): WorkActor {
  return {
    kind: "human",
    account: {
      humanId: human.id,
      email: human.email,
      isSystemAdministrator: false,
      emailVerifiedAt: new Date(),
    },
  };
}

function first<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("expected at least one row");
  return row;
}

const byString = (left: string, right: string) => left.localeCompare(right);
const sortedStrings = (values: readonly string[]) => values.toSorted(byString);
const sendBackEndpoint = (issueId: string) => `/api/issues/${issueId}/send-back`;

async function observeIssue(issueId: string) {
  const row = first(await database.db.select().from(issues).where(eq(issues.id, issueId)));
  const [openVisit] = await database.db
    .select({ requirementsRevisionId: issueReviewVisits.requirementsRevisionId })
    .from(issueReviewVisits)
    .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt)))
    .limit(1);
  const [latestRevision] = await database.db
    .select({ id: issueRequirementsRevisions.id })
    .from(issueRequirementsRevisions)
    .where(eq(issueRequirementsRevisions.issueId, issueId))
    .orderBy(desc(issueRequirementsRevisions.revision))
    .limit(1);
  const liveSessions = await database.db
    .select({ id: workSessions.id })
    .from(workSessions)
    .where(
      and(
        eq(workSessions.issueId, issueId),
        eq(workSessions.status, "active"),
        sql`${workSessions.leaseExpiresAt} > statement_timestamp()`,
      ),
    );
  const dispatches = await database.db
    .select({ state: runnerDispatches.state })
    .from(runnerDispatches)
    .where(
      and(
        eq(runnerDispatches.issueId, issueId),
        inArray(runnerDispatches.state, ["pending", "uncertain"]),
      ),
    );
  const reservation = dispatches.some((d) => d.state === "uncertain")
    ? "UncertainReservation"
    : dispatches.some((d) => d.state === "pending")
      ? "PendingReservation"
      : "NoReservation";
  const statusMap: Record<string, string> = {
    backlog: "Backlog",
    todo: "Todo",
    in_progress: "InProgress",
    review: "Review",
    done: "Done",
    cancelled: "Cancelled",
  };
  return {
    status: statusMap[row.status] ?? row.status,
    needs_input: row.needsInput,
    session: liveSessions.length > 0 ? "LiveSession" : "NoSession",
    trashed: row.deletedAt !== null,
    purged: row.purgedAt !== null,
    closed_at: row.closedAt !== null,
    open_visit: openVisit !== undefined,
    requirements_fresh:
      openVisit === undefined ||
      (latestRevision !== undefined && latestRevision.id === openVisit.requirementsRevisionId),
    reservation,
  };
}

describe("workspace Review queue", () => {
  it("groups readable review issues oldest-first with counts, display fields, and latest handoff actor", async () => {
    const owner = await insertHuman("owner");
    const caller = await insertHuman("caller");
    const other = await insertHuman("other");
    const outsider = await insertHuman("outsider");
    const workspace = await insertWorkspace(owner, "Review workspace");
    await addMember(workspace.id, caller.id);
    await addMember(workspace.id, other.id);

    const readable = await insertProject(workspace.id, owner, "Readable");
    await grant(readable.id, caller.id, ProjectAccessLevel.enum.read, owner);
    await grant(readable.id, other.id, ProjectAccessLevel.enum.contribute, owner);

    const contributing = await insertProject(workspace.id, owner, "Contributing");
    await grant(contributing.id, caller.id, ProjectAccessLevel.enum.contribute, owner);

    const ungranted = await insertProject(workspace.id, owner, "Ungranted");
    await grant(ungranted.id, other.id, ProjectAccessLevel.enum.contribute, owner);

    const trashedProject = await insertProject(workspace.id, owner, "Trashed project", {
      deleted: true,
    });
    await grant(trashedProject.id, caller.id, ProjectAccessLevel.enum.contribute, owner);

    const foreignWorkspace = await insertWorkspace(caller, "Foreign workspace");
    const foreignProject = await insertProject(foreignWorkspace.id, caller, "Foreign project");

    const agent = await insertAgent(caller, workspace.id, readable.id);

    const t0 = new Date("2026-01-01T00:00:00.000Z");
    const t1 = new Date("2026-01-02T00:00:00.000Z");
    const t2 = new Date("2026-01-03T00:00:00.000Z");
    const t3 = new Date("2026-01-04T00:00:00.000Z");
    const t4 = new Date("2026-01-05T00:00:00.000Z");
    const t5 = new Date("2026-01-06T00:00:00.000Z");

    const otherOldest = await insertIssue(readable, owner, {
      title: "Someone else's old handoff",
      status: "review",
      assignee: other,
      updatedAt: t0,
    });
    const mineOld = await insertIssue(readable, owner, {
      title: "My older handoff",
      status: "review",
      priority: "high",
      assignee: caller,
      updatedAt: t1,
    });
    const label = await insertIssueLabel(readable.id, mineOld.id, owner);
    const unassigned = await insertIssue(contributing, owner, {
      title: "Unassigned handoff",
      status: "review",
      updatedAt: t2,
    });
    const mineNew = await insertIssue(contributing, owner, {
      title: "My newer handoff",
      status: "review",
      assignee: caller,
      updatedAt: t3,
    });
    const needsInputReview = await insertIssue(readable, owner, {
      title: "Review with needs input",
      status: "review",
      assignee: other,
      needsInput: true,
      updatedAt: t4,
    });
    const omittedTrashedIssue = await insertIssue(readable, owner, {
      title: "Trashed review issue",
      status: "review",
      deleted: true,
      updatedAt: t5,
    });
    const omittedTodo = await insertIssue(readable, owner, {
      title: "Todo issue",
      status: "todo",
      updatedAt: t5,
    });
    const omittedUngranted = await insertIssue(ungranted, owner, {
      title: "Ungranted review issue",
      status: "review",
      updatedAt: t5,
    });
    const omittedTrashedProjectIssue = await insertIssue(trashedProject, owner, {
      title: "Trashed project review issue",
      status: "review",
      updatedAt: t5,
    });
    const omittedForeignIssue = await insertIssue(foreignProject, caller, {
      title: "Foreign review issue",
      status: "review",
      updatedAt: t5,
    });

    await insertActivity(
      readable.id,
      mineOld.id,
      "issue_review_handoff",
      { humanId: other.id },
      t0,
    );
    await insertActivity(
      readable.id,
      mineOld.id,
      "issue_review_handoff",
      { agentId: agent.agentId },
      t1,
    );
    await insertActivity(
      contributing.id,
      mineNew.id,
      "issue_review_handoff",
      { humanId: other.id },
      t2,
    );

    const res = await requestJson(`/api/workspaces/${workspace.id}/review-queue`, {
      cookie: caller.cookie,
    });
    expect(res.status).toBe(200);
    const body = ReviewQueueResponse.parse(await res.json());
    expect(body.waitingOnYou.map((item) => item.id)).toEqual([mineOld.id, mineNew.id]);
    expect(body.everyoneElse.map((item) => item.id)).toEqual([
      otherOldest.id,
      unassigned.id,
      needsInputReview.id,
    ]);
    expect(body.waitingOnYouCount).toBe(2);
    expect(body.everyoneElseCount).toBe(3);
    expect(body.totalCount).toBe(5);

    const mineOldItem = first(body.waitingOnYou);
    expect(mineOldItem).toMatchObject({
      id: mineOld.id,
      identifier: `${readable.key}-${mineOld.number}`,
      title: mineOld.title,
      projectId: readable.id,
      projectKey: readable.key,
      projectName: readable.name,
      priority: "high",
      labels: [expect.objectContaining(label)],
      assignee: { humanId: caller.id, displayName: caller.email, avatarUrl: null },
      needsInput: false,
      updatedAt: t1.toISOString(),
      actor: {
        agentId: agent.agentId,
        agentName: agent.name,
        displayName: agent.name,
        avatarUrl: null,
      },
    });
    expect(first(body.everyoneElse).actor).toBeNull();
    expect(body.everyoneElse.find((item) => item.id === needsInputReview.id)?.needsInput).toBe(
      true,
    );
    expect(body.waitingOnYou.find((item) => item.id === mineNew.id)?.actor).toMatchObject({
      humanId: other.id,
      email: other.email,
    });

    const serialized = JSON.stringify(body);
    for (const omitted of [
      omittedTrashedIssue.id,
      omittedTodo.id,
      omittedUngranted.id,
      omittedTrashedProjectIssue.id,
      omittedForeignIssue.id,
    ]) {
      expect(serialized).not.toContain(omitted);
    }
    expect(serialized).not.toContain(ungranted.id);
    expect(serialized).not.toContain(trashedProject.id);
    expect(serialized).not.toContain(foreignProject.id);

    await expectProblem(
      await requestJson(`/api/workspaces/${workspace.id}/review-queue`, {
        cookie: outsider.cookie,
      }),
      404,
      "workspace_not_found",
    );
  });

  it("accepts a deduplicated batch atomically, recording activity and webhook deliveries", async () => {
    const owner = await insertHuman("owner");
    const actor = await insertHuman("actor");
    const workspace = await insertWorkspace(owner, "Accept workspace");
    await addMember(workspace.id, actor.id);
    const firstProject = await insertProject(workspace.id, owner, "First");
    const secondProject = await insertProject(workspace.id, owner, "Second");
    await grant(firstProject.id, actor.id, ProjectAccessLevel.enum.contribute, owner);
    await grant(secondProject.id, actor.id, ProjectAccessLevel.enum.contribute, owner);
    await insertWebhook(workspace.id, owner);

    const firstIssue = await insertIssue(firstProject, owner, {
      title: "Accept first",
      status: "review",
    });
    const secondIssue = await insertIssue(secondProject, owner, {
      title: "Accept second",
      status: "review",
    });

    const res = await requestJson(`/api/workspaces/${workspace.id}/review-queue/accept`, {
      method: "POST",
      cookie: actor.cookie,
      body: { issueIds: [secondIssue.id, firstIssue.id, secondIssue.id] },
    });
    expect(res.status).toBe(200);
    const accepted = AcceptReviewQueueResponse.parse(await res.json());
    expect(accepted.acceptedCount).toBe(2);
    expect(accepted.acceptedIds.toSorted(byString)).toEqual(
      sortedStrings([firstIssue.id, secondIssue.id]),
    );

    const rows = await database.db
      .select()
      .from(issues)
      .where(and(eq(issues.status, "done"), eq(issues.updatedByHumanId, actor.id)));
    expect(sortedStrings(rows.map((row) => row.id))).toEqual(
      sortedStrings([firstIssue.id, secondIssue.id]),
    );
    for (const row of rows) {
      expect(row.closedAt).not.toBeNull();
    }

    const activities = await database.db
      .select()
      .from(projectActivity)
      .where(eq(projectActivity.type, "issue_closed"));
    expect(sortedStrings(activities.map((activity) => activity.issueId ?? ""))).toEqual(
      sortedStrings([firstIssue.id, secondIssue.id]),
    );
    for (const activity of activities) {
      expect(activity).toMatchObject({
        actorHumanId: actor.id,
        detail: { kind: "issue_closed", from: "review", to: "done" },
      });
    }

    const deliveries = await database.db.select().from(webhookDeliveries);
    expect(sortedStrings(deliveries.map((delivery) => delivery.event))).toEqual([
      "issue_closed",
      "issue_closed",
    ]);

    await expectProblem(
      await requestJson(`/api/workspaces/${workspace.id}/review-queue/accept`, {
        method: "POST",
        cookie: actor.cookie,
        body: { issueIds: [firstIssue.id] },
      }),
      409,
      "issue_not_in_review",
    );
    await expectProblem(
      await requestJson(`/api/workspaces/${workspace.id}/review-queue/accept`, {
        method: "POST",
        cookie: actor.cookie,
        body: { issueIds: [] },
      }),
      400,
      "validation_failed",
    );
    await expectProblem(
      await requestJson(`/api/workspaces/${workspace.id}/review-queue/accept`, {
        method: "POST",
        cookie: actor.cookie,
        body: { issueIds: Array.from({ length: 201 }, () => randomUUID()) },
      }),
      400,
      "validation_failed",
    );
  });

  it("rejects the whole accept batch for every ineligible issue without partial writes", async () => {
    const owner = await insertHuman("owner");
    const actor = await insertHuman("actor");
    const workspace = await insertWorkspace(owner, "Atomic workspace");
    await addMember(workspace.id, actor.id);

    const contributing = await insertProject(workspace.id, owner, "Contributing");
    await grant(contributing.id, actor.id, ProjectAccessLevel.enum.contribute, owner);
    const readable = await insertProject(workspace.id, owner, "Readable");
    await grant(readable.id, actor.id, ProjectAccessLevel.enum.read, owner);
    const ungranted = await insertProject(workspace.id, owner, "Ungranted");
    const trashedProject = await insertProject(workspace.id, owner, "Trashed", { deleted: true });
    await grant(trashedProject.id, actor.id, ProjectAccessLevel.enum.contribute, owner);

    const foreignWorkspace = await insertWorkspace(actor, "Foreign");
    const foreignProject = await insertProject(foreignWorkspace.id, actor, "Foreign project");

    const valid = await insertIssue(contributing, owner, {
      title: "Valid review issue",
      status: "review",
    });
    const foreignIssue = await insertIssue(foreignProject, owner, {
      title: "Foreign review issue",
      status: "review",
    });
    const ungrantedIssue = await insertIssue(ungranted, owner, {
      title: "Ungranted review issue",
      status: "review",
    });
    const readOnlyIssue = await insertIssue(readable, owner, {
      title: "Read-only review issue",
      status: "review",
    });
    const trashedIssue = await insertIssue(contributing, owner, {
      title: "Trashed review issue",
      status: "review",
      deleted: true,
    });
    const trashedProjectIssue = await insertIssue(trashedProject, owner, {
      title: "Trashed project issue",
      status: "review",
    });
    const todoIssue = await insertIssue(contributing, owner, {
      title: "Todo issue",
      status: "todo",
    });
    const needsInputIssue = await insertIssue(contributing, owner, {
      title: "Needs input review issue",
      status: "review",
      needsInput: true,
    });
    await insertWebhook(workspace.id, owner);

    const cases: { id: string; status: number; code: string }[] = [
      { id: foreignIssue.id, status: 404, code: "issue_not_found" },
      { id: ungrantedIssue.id, status: 404, code: "issue_not_found" },
      { id: readOnlyIssue.id, status: 403, code: "insufficient_project_access" },
      { id: trashedIssue.id, status: 404, code: "issue_not_found" },
      { id: trashedProjectIssue.id, status: 404, code: "issue_not_found" },
      { id: todoIssue.id, status: 409, code: "issue_not_in_review" },
      { id: needsInputIssue.id, status: 409, code: "issue_needs_input" },
      { id: randomUUID(), status: 404, code: "issue_not_found" },
    ];

    for (const testCase of cases) {
      const res = await requestJson(`/api/workspaces/${workspace.id}/review-queue/accept`, {
        method: "POST",
        cookie: actor.cookie,
        body: { issueIds: [valid.id, testCase.id] },
      });
      await expectProblem(res, testCase.status, testCase.code);

      const [validRow] = await database.db
        .select({ status: issues.status, closedAt: issues.closedAt })
        .from(issues)
        .where(eq(issues.id, valid.id));
      expect(validRow).toEqual({ status: "review", closedAt: null });
      expect(
        await database.db
          .select()
          .from(projectActivity)
          .where(eq(projectActivity.type, "issue_closed")),
      ).toHaveLength(0);
      expect(await database.db.select().from(webhookDeliveries)).toHaveLength(0);
    }
  });

  it("answers 404 for a foreign-workspace issue even when the caller can read it", async () => {
    const ownerA = await insertHuman("owner-a");
    const ownerB = await insertHuman("owner-b");
    const caller = await insertHuman("caller");
    const workspaceA = await insertWorkspace(ownerA, "Workspace A");
    await addMember(workspaceA.id, caller.id);
    const projectA = await insertProject(workspaceA.id, ownerA, "Project A");
    await grant(projectA.id, caller.id, ProjectAccessLevel.enum.contribute, ownerA);
    const validIssue = await insertIssue(projectA, ownerA, {
      title: "Valid workspace A review",
      status: "review",
    });

    const workspaceB = await insertWorkspace(ownerB, "Workspace B");
    await addMember(workspaceB.id, caller.id);
    const projectB = await insertProject(workspaceB.id, ownerB, "Project B");
    await grant(projectB.id, caller.id, ProjectAccessLevel.enum.read, ownerB);
    const foreignReadableIssue = await insertIssue(projectB, ownerB, {
      title: "Readable workspace B review",
      status: "review",
    });

    const res = await requestJson(`/api/workspaces/${workspaceA.id}/review-queue/accept`, {
      method: "POST",
      cookie: caller.cookie,
      body: { issueIds: [validIssue.id, foreignReadableIssue.id] },
    });
    await expectProblem(res, 404, "issue_not_found");

    const rows = await database.db
      .select({ id: issues.id, status: issues.status, closedAt: issues.closedAt })
      .from(issues)
      .where(inArray(issues.id, [validIssue.id, foreignReadableIssue.id]));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ status: "review", closedAt: null });
    }
    expect(
      await database.db
        .select()
        .from(projectActivity)
        .where(eq(projectActivity.type, "issue_closed")),
    ).toHaveLength(0);
  });

  it("serializes concurrent accept batches with canonical lock ordering", async () => {
    const owner = await insertHuman("owner");
    const actor = await insertHuman("actor");
    const workspace = await insertWorkspace(owner, "Concurrent workspace");
    await addMember(workspace.id, actor.id);
    const project = await insertProject(workspace.id, owner, "Concurrent project");
    await grant(project.id, actor.id, ProjectAccessLevel.enum.contribute, owner);
    const firstIssue = await insertIssue(project, owner, {
      title: "Concurrent first",
      status: "review",
    });
    const secondIssue = await insertIssue(project, owner, {
      title: "Concurrent second",
      status: "review",
    });

    const [left, right] = await Promise.all([
      requestJson(`/api/workspaces/${workspace.id}/review-queue/accept`, {
        method: "POST",
        cookie: actor.cookie,
        body: { issueIds: [firstIssue.id, secondIssue.id] },
      }),
      requestJson(`/api/workspaces/${workspace.id}/review-queue/accept`, {
        method: "POST",
        cookie: actor.cookie,
        body: { issueIds: [secondIssue.id, firstIssue.id] },
      }),
    ]);

    const successes = [left, right].filter((res) => res.status === 200);
    const failures = [left, right].filter((res) => res.status !== 200);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    await expect(failures[0]!.json()).resolves.toMatchObject({
      status: 409,
      code: "issue_not_in_review",
    });

    const rows = await database.db
      .select({ id: issues.id, status: issues.status })
      .from(issues)
      .where(eq(issues.projectId, project.id));
    expect(rows.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
      [
        { id: firstIssue.id, status: "done" },
        { id: secondIssue.id, status: "done" },
      ].toSorted((a, b) => a.id.localeCompare(b.id)),
    );
  });
});

describe("atomic send-back", () => {
  it("posts the feedback comment, moves review to todo, and notifies mentions, assignee, and webhooks", async () => {
    const owner = await insertHuman("owner");
    const actor = await insertHuman("actor");
    const assignee = await insertHuman("assignee");
    const mentioned = await insertHuman("mentioned");
    const workspace = await insertWorkspace(owner, "Send-back workspace");
    await addMember(workspace.id, actor.id);
    await addMember(workspace.id, assignee.id);
    await addMember(workspace.id, mentioned.id);
    const project = await insertProject(workspace.id, owner, "Send-back project");
    await grant(project.id, actor.id, ProjectAccessLevel.enum.contribute, owner);
    await grant(project.id, assignee.id, ProjectAccessLevel.enum.read, owner);
    await grant(project.id, mentioned.id, ProjectAccessLevel.enum.read, owner);
    await insertWebhook(workspace.id, owner);

    const issue = await insertIssue(project, owner, {
      title: "Needs revision",
      status: "review",
      assignee,
    });

    const body = `  Please revisit this, @${mentioned.handle}.  `;
    const res = await requestJson(`/api/issues/${issue.id}/send-back`, {
      method: "POST",
      cookie: actor.cookie,
      body: { body },
    });
    expect(res.status).toBe(200);
    const returned = Issue.parse(await res.json());
    expect(returned).toMatchObject({
      id: issue.id,
      status: "todo",
      closedAt: null,
      updatedBy: { humanId: actor.id },
    });

    const [row] = await database.db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row).toMatchObject({
      status: "todo",
      closedAt: null,
      updatedByHumanId: actor.id,
      updatedByAgentId: null,
    });

    const comments = await requestJson(`/api/issues/${issue.id}/comments`, {
      cookie: actor.cookie,
    });
    expect(comments.status).toBe(200);
    const commentBody = IssueCommentsResponse.parse(await comments.json());
    expect(commentBody).toHaveLength(1);
    expect(commentBody[0]).toMatchObject({
      issueId: issue.id,
      body: `Please revisit this, @${mentioned.handle}.`,
      author: { humanId: actor.id },
    });

    const activities = await database.db
      .select()
      .from(projectActivity)
      .where(eq(projectActivity.issueId, issue.id));
    expect(sortedStrings(activities.map((activity) => activity.type))).toEqual(
      sortedStrings(["issue_commented", "issue_edited"]),
    );
    expect(activities.find((activity) => activity.type === "issue_edited")).toMatchObject({
      actorHumanId: actor.id,
      detail: {
        kind: "issue_edited",
        changes: [{ kind: "status", from: "review", to: "todo" }],
      },
    });

    const notes = await database.db
      .select()
      .from(notifications)
      .where(eq(notifications.issueId, issue.id));
    const forMentioned = notes.find((note) => note.humanId === mentioned.id);
    expect(forMentioned).toMatchObject({ kind: "issue_mentioned", summary: issue.title });
    const forAssignee = notes.find((note) => note.humanId === assignee.id);
    expect(forAssignee).toBeDefined();
    expect(forAssignee?.summary).toBe("Work sent back for changes");
    expect(forAssignee?.activityId).toBe(
      activities.find((activity) => activity.type === "issue_edited")?.id,
    );
    expect(notes.some((note) => note.humanId === actor.id)).toBe(false);

    const deliveries = await database.db.select().from(webhookDeliveries);
    expect(sortedStrings(deliveries.map((delivery) => delivery.event))).toEqual(
      sortedStrings(["issue_commented", "issue_edited"]),
    );

    // When the actor is the assignee, no self-notification is written.
    const ownIssue = await insertIssue(project, owner, {
      title: "Actor's own handoff",
      status: "review",
      assignee: actor,
    });
    const ownRes = await requestJson(`/api/issues/${ownIssue.id}/send-back`, {
      method: "POST",
      cookie: actor.cookie,
      body: { body: "Please revise without notifying me." },
    });
    expect(ownRes.status).toBe(200);
    const ownNotes = await database.db
      .select()
      .from(notifications)
      .where(eq(notifications.issueId, ownIssue.id));
    expect(ownNotes.some((note) => note.humanId === actor.id)).toBe(false);

    // When the assignee is also @mentioned, the mention notification stays on
    // the comment activity while the assignee notification uses the edit
    // activity, so both rows coexist without colliding on the unique index.
    const mentionedAssigneeIssue = await insertIssue(project, owner, {
      title: "Mentioned assignee handoff",
      status: "review",
      assignee,
    });
    const mentionedRes = await requestJson(`/api/issues/${mentionedAssigneeIssue.id}/send-back`, {
      method: "POST",
      cookie: actor.cookie,
      body: { body: `@${assignee.handle} please revise this too.` },
    });
    expect(mentionedRes.status).toBe(200);
    const mentionedNotes = await database.db
      .select()
      .from(notifications)
      .where(eq(notifications.issueId, mentionedAssigneeIssue.id));
    const assigneeNotes = mentionedNotes.filter((note) => note.humanId === assignee.id);
    expect(assigneeNotes).toHaveLength(2);
    expect(sortedStrings(assigneeNotes.map((note) => note.kind))).toEqual([
      "handoff",
      "issue_mentioned",
    ]);
    const mentionedActivities = await database.db
      .select()
      .from(projectActivity)
      .where(eq(projectActivity.issueId, mentionedAssigneeIssue.id));
    const commentActivity = mentionedActivities.find(
      (activity) => activity.type === "issue_commented",
    );
    const editActivity = mentionedActivities.find((activity) => activity.type === "issue_edited");
    expect(assigneeNotes.find((note) => note.kind === "issue_mentioned")?.activityId).toBe(
      commentActivity?.id,
    );
    expect(assigneeNotes.find((note) => note.kind === "handoff")?.activityId).toBe(
      editActivity?.id,
    );
  });

  it("rejects invalid send-backs without partial writes", async () => {
    const owner = await insertHuman("owner");
    const actor = await insertHuman("actor");
    const reader = await insertHuman("reader");
    const outsider = await insertHuman("outsider");
    const workspace = await insertWorkspace(owner, "Reject workspace");
    await addMember(workspace.id, actor.id);
    await addMember(workspace.id, reader.id);
    const project = await insertProject(workspace.id, owner, "Reject project");
    await grant(project.id, actor.id, ProjectAccessLevel.enum.contribute, owner);
    await grant(project.id, reader.id, ProjectAccessLevel.enum.read, owner);
    const trashedProject = await insertProject(workspace.id, owner, "Trashed reject project", {
      deleted: true,
    });
    await grant(trashedProject.id, actor.id, ProjectAccessLevel.enum.contribute, owner);

    const reviewIssue = await insertIssue(project, owner, {
      title: "Still in review",
      status: "review",
    });
    const todoIssue = await insertIssue(project, owner, {
      title: "Already todo",
      status: "todo",
    });
    const trashedIssue = await insertIssue(project, owner, {
      title: "Trashed review",
      status: "review",
      deleted: true,
    });
    const trashedProjectIssue = await insertIssue(trashedProject, owner, {
      title: "Trashed project review",
      status: "review",
    });

    const expectNoWrites = async () => {
      const [row] = await database.db
        .select({ status: issues.status, closedAt: issues.closedAt })
        .from(issues)
        .where(eq(issues.id, reviewIssue.id));
      expect(row).toEqual({ status: "review", closedAt: null });
      expect(
        await database.db
          .select()
          .from(issueComments)
          .where(eq(issueComments.issueId, reviewIssue.id)),
      ).toHaveLength(0);
      expect(
        await database.db
          .select()
          .from(projectActivity)
          .where(eq(projectActivity.issueId, reviewIssue.id)),
      ).toHaveLength(0);
    };

    await expectProblem(
      await requestJson(sendBackEndpoint(reviewIssue.id), {
        method: "POST",
        cookie: actor.cookie,
        body: { body: "   " },
      }),
      400,
      "validation_failed",
    );
    await expectProblem(
      await requestJson(sendBackEndpoint(reviewIssue.id), {
        method: "POST",
        cookie: actor.cookie,
        body: {},
      }),
      400,
      "validation_failed",
    );
    await expectProblem(
      await requestJson(sendBackEndpoint(todoIssue.id), {
        method: "POST",
        cookie: actor.cookie,
        body: { body: "Put it back" },
      }),
      409,
      "issue_not_in_review",
    );
    await expectProblem(
      await requestJson(sendBackEndpoint(trashedIssue.id), {
        method: "POST",
        cookie: actor.cookie,
        body: { body: "Put it back" },
      }),
      404,
      "issue_not_found",
    );
    await expectProblem(
      await requestJson(sendBackEndpoint(trashedProjectIssue.id), {
        method: "POST",
        cookie: actor.cookie,
        body: { body: "Put it back" },
      }),
      404,
      "issue_not_found",
    );
    await expectProblem(
      await requestJson(sendBackEndpoint(reviewIssue.id), {
        method: "POST",
        cookie: reader.cookie,
        body: { body: "Read-only cannot decide" },
      }),
      403,
      "insufficient_project_access",
    );
    await expectProblem(
      await requestJson(sendBackEndpoint(reviewIssue.id), {
        method: "POST",
        cookie: outsider.cookie,
        body: { body: "Outsider cannot decide" },
      }),
      404,
      "issue_not_found",
    );
    await expectProblem(
      await requestJson(sendBackEndpoint(randomUUID()), {
        method: "POST",
        cookie: actor.cookie,
        body: { body: "Missing issue" },
      }),
      404,
      "issue_not_found",
    );
    await expectNoWrites();
  });
});

describe("Review queue authorization", () => {
  it("refuses anonymous callers and agent API keys on all three endpoints", async () => {
    const owner = await insertHuman("owner");
    const workspace = await insertWorkspace(owner, "Auth workspace");
    const project = await insertProject(workspace.id, owner, "Auth project");
    const reviewIssue = await insertIssue(project, owner, {
      title: "Agent proof review",
      status: "review",
    });
    const agent = await insertAgent(owner, workspace.id, project.id);

    const paths = [
      {
        path: `/api/workspaces/${workspace.id}/review-queue`,
        method: "GET",
        body: undefined,
      },
      {
        path: `/api/workspaces/${workspace.id}/review-queue/accept`,
        method: "POST",
        body: { issueIds: [reviewIssue.id] },
      },
      {
        path: `/api/issues/${reviewIssue.id}/send-back`,
        method: "POST",
        body: { body: "Agent should not do this" },
      },
    ] as const;

    for (const target of paths) {
      await expectProblem(
        await requestJson(target.path, { method: target.method, body: target.body }),
        401,
        "not_signed_in",
      );
      await expectProblem(
        await requestJson(target.path, {
          method: target.method,
          body: target.body,
          bearer: agent.secret,
        }),
        403,
        "agents_cannot_use_review_queue",
      );
    }

    const [row] = await database.db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, reviewIssue.id));
    expect(row?.status).toBe("review");
    expect(
      await database.db
        .select()
        .from(issueComments)
        .where(eq(issueComments.issueId, reviewIssue.id)),
    ).toHaveLength(0);
  });

  it("serves requirements history and visits over REST with issue read access (#404)", async () => {
    const owner = await insertHuman("context-owner");
    const workspace = await insertWorkspace(owner, "Context workspace");
    const project = await insertProject(workspace.id, owner, "Context project");
    const actor = humanActor(owner);
    const issue = await service.createIssue(actor, project.id, { title: "Context issue" });
    await service.updateIssue(actor, issue.id, { status: "review" });

    const res = await requestJson(`/api/issues/${issue.id}/review-context`, {
      cookie: owner.cookie,
    });
    expect(res.status).toBe(200);
    const context = IssueReviewContext.parse(await res.json());
    expect(context.currentRequirements).toMatchObject({ revision: 1, title: "Context issue" });
    expect(context.visits[0]).toMatchObject({
      sequence: 1,
      source: "manual",
      exitReason: null,
      requirementsChanged: false,
    });

    const outsider = await insertHuman("context-outsider");
    await expectProblem(
      await requestJson(`/api/issues/${issue.id}/review-context`, { cookie: outsider.cookie }),
      404,
      "issue_not_found",
    );
    await expectProblem(
      await requestJson(`/api/issues/${issue.id}/review-context`),
      401,
      "not_signed_in",
    );
  });
});

describe("issue lifecycle trace conformance", () => {
  it("follows send_back and accept_review transitions in spec/issue_lifecycle.spock", async () => {
    const owner = await insertHuman("owner");
    const workspace = await insertWorkspace(owner, "Trace workspace");
    const project = await insertProject(workspace.id, owner, "Trace project");
    const actor = humanActor(owner);

    const issue = await service.createIssue(actor, project.id, { title: "Trace issue" });

    const startSession = async () => {
      const agentId = randomUUID();
      const runId = randomUUID();
      const workSessionId = randomUUID();
      await database.db.insert(agents).values({
        id: agentId,
        humanId: owner.id,
        name: `trace-agent-${agentId.slice(0, 8)}`,
      });
      await database.db.insert(runs).values({ id: runId, agentId, workspaceId: workspace.id });
      await database.db.insert(workSessions).values({
        id: workSessionId,
        agentId,
        runId,
        workspaceId: workspace.id,
        issueId: issue.id,
        status: "active",
        leaseExpiresAt: sql`statement_timestamp() + interval '5 minutes'`,
      });
      await service.updateIssue(actor, issue.id, { status: "in_progress" });
      return workSessionId;
    };
    const completeReview = async (workSessionId: string) => {
      await database.db
        .update(workSessions)
        .set({
          status: "completed",
          endedAt: sql`statement_timestamp()`,
          updatedAt: sql`statement_timestamp()`,
        })
        .where(eq(workSessions.id, workSessionId));
      await service.updateIssue(actor, issue.id, { status: "review" });
    };

    const trace = createTrace(await observeIssue(issue.id));
    const firstSession = await startSession();
    trace.step("claim", await observeIssue(issue.id));
    await completeReview(firstSession);
    trace.step("complete_review", await observeIssue(issue.id));

    await service.sendBackIssue(actor, issue.id, { body: "Please revise the implementation." });
    trace.step("send_back", await observeIssue(issue.id));

    await service.updateIssue(actor, issue.id, { status: "review" });
    trace.step("manual_review", await observeIssue(issue.id));
    await service.updateIssue(actor, issue.id, { title: "Trace issue revised" });
    trace.step("edit_requirements", await observeIssue(issue.id));
    await service.sendBackIssue(actor, issue.id, { body: "Still missing a check." });
    trace.step("send_back", await observeIssue(issue.id));

    const secondSession = await startSession();
    trace.step("claim", await observeIssue(issue.id));
    await completeReview(secondSession);
    trace.step("complete_review", await observeIssue(issue.id));

    await service.acceptReviewQueue(actor, workspace.id, { issueIds: [issue.id] });
    trace.step("accept_review", await observeIssue(issue.id));

    await expect(trace).toConformTo("spec/issue_lifecycle.spock", {
      model: "safe",
      requireFields: [
        "status",
        "needs_input",
        "session",
        "trashed",
        "purged",
        "closed_at",
        "open_visit",
        "requirements_fresh",
        "reservation",
      ],
    });
  });
});
