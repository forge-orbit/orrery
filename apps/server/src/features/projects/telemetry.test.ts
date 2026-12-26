import { randomBytes, randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  Issue,
  type IssueActivityDetail,
  type IssueStatus,
  Project,
  ProjectTelemetry,
  type ProjectTelemetryWindow,
  Problem,
} from "@orrery/contract";
import { eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  browserSessions,
  humans,
  projectAccessGrants,
  projectActivity,
  runs,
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
import { createProjectsFeature } from "./index.ts";

const SECRET = "correct horse battery staple telemetry";
const EMAIL = "telemetry-admin@example.com";
const PASSWORD = "telemetry-admin-password";
const PUBLIC_URL = "http://orrery.test";
const silentLogger = createLogger("error");

const postJson = (app: Hono, path: string, body: unknown, cookie?: string) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });

const patchJson = (app: Hono, path: string, body: unknown, cookie?: string) =>
  app.request(path, {
    method: "PATCH",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });

const getJson = (app: Hono, path: string, cookie?: string) =>
  app.request(path, cookie ? { headers: { cookie } } : undefined);

const problemBody = async (res: Response) => Problem.parse(await res.json());

async function expectProblem(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toBe("application/problem+json");
  expect(await problemBody(res)).toMatchObject({ status, code });
}

let database: Database;

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

async function bootstrapAdmin(app: Hono) {
  const res = await postJson(app, "/api/setup/admin", {
    secret: SECRET,
    email: EMAIL,
    password: PASSWORD,
  });
  expect(res.status).toBe(201);
}

async function cookieFor(app: Hono, email: string, password: string) {
  const res = await postJson(app, "/api/auth/login", { email, password });
  expect(res.status).toBe(200);
  const cookie = res.headers
    .getSetCookie()
    .find((candidate) => candidate.startsWith("orrery_session="))
    ?.split(";")[0];
  if (cookie === undefined) throw new Error("the session cookie was not set");
  return cookie;
}

async function adminId() {
  const [admin] = await database.db
    .select({ id: humans.id })
    .from(humans)
    .where(eq(humans.email, EMAIL));
  if (admin === undefined) throw new Error("the administrator was not found");
  return admin.id;
}

async function personalWorkspaceId(humanId: string) {
  const [workspace] = await database.db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.personalOwnerHumanId, humanId));
  if (workspace === undefined) throw new Error("the personal workspace was not found");
  return workspace.id;
}

async function insertHuman(email: string) {
  const [human] = await database.db
    .insert(humans)
    .values({
      id: randomUUID(),
      email,
      passwordHash: "scrypt$anything",
      emailVerifiedAt: sql`now()`,
    })
    .returning();
  if (human === undefined) throw new Error("the account was not created");
  return human;
}

async function sessionFor(humanId: string) {
  const token = randomBytes(32).toString("base64url");
  await database.db.insert(browserSessions).values({
    id: randomUUID(),
    humanId,
    tokenHash: tokenHash(token),
    expiresAt: sql`now() + interval '1 hour'`,
  });
  return `orrery_session=${token}`;
}

async function createProject(
  app: Hono,
  cookie: string,
  workspaceId: string,
  name = "Telemetry Project",
): Promise<Project> {
  const res = await postJson(app, `/api/workspaces/${workspaceId}/projects`, { name }, cookie);
  expect(res.status).toBe(201);
  return Project.parse(await res.json());
}

async function createIssue(
  app: Hono,
  cookie: string,
  projectId: string,
  title: string,
): Promise<Issue> {
  const res = await postJson(app, `/api/projects/${projectId}/issues`, { title }, cookie);
  expect(res.status).toBe(201);
  return Issue.parse(await res.json());
}

async function createAgentRun(workspaceId: string, humanId: string) {
  const agentId = randomUUID();
  await database.db.insert(agents).values({
    id: agentId,
    humanId,
    name: `telemetry-agent-${agentId}`,
  });
  const runId = randomUUID();
  await database.db.insert(runs).values({
    id: runId,
    agentId,
    workspaceId,
    status: "active",
  });
  return { agentId, runId };
}

async function insertSession(input: {
  agentId: string;
  runId: string;
  workspaceId: string;
  issueId: string;
  createdAt: Date;
  inputTokens?: number | null;
  outputTokens?: number | null;
  costUsdMicros?: number | null;
}) {
  await database.db.insert(workSessions).values({
    id: randomUUID(),
    agentId: input.agentId,
    runId: input.runId,
    workspaceId: input.workspaceId,
    issueId: input.issueId,
    status: "completed",
    leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    inputTokens: input.inputTokens ?? null,
    outputTokens: input.outputTokens ?? null,
    costUsdMicros: input.costUsdMicros ?? null,
    createdAt: input.createdAt,
  });
}

async function insertActivity(input: {
  projectId: string;
  issueId: string;
  actorHumanId: string;
  createdAt: Date;
  type?: "issue_edited";
  detail: IssueActivityDetail;
}) {
  await database.db.insert(projectActivity).values({
    id: randomUUID(),
    projectId: input.projectId,
    issueId: input.issueId,
    actorHumanId: input.actorHumanId,
    type: input.type ?? "issue_edited",
    summary: "Telemetry activity",
    detail: input.detail,
    createdAt: input.createdAt,
  });
}

async function telemetry(
  app: Hono,
  cookie: string,
  projectId: string,
  window?: ProjectTelemetryWindow,
) {
  const query = window === undefined ? "" : `?window=${window}`;
  const res = await getJson(app, `/api/projects/${projectId}/telemetry${query}`, cookie);
  expect(res.status).toBe(200);
  return ProjectTelemetry.parse(await res.json());
}

describe("project telemetry rollups (#371)", () => {
  let pg: StartedPostgreSqlContainer;
  let app: Hono;

  beforeAll(async () => {
    pg = await new PostgreSqlContainer("postgres:18").start();
    database = createDb(pg.getConnectionUri());
    const migrationsDir = new URL("../../../../../db/migrations", import.meta.url).pathname;
    await migrate(database.sql, migrationsDir);
    const accounts = createAccountsFeature({
      db: database.db,
      setupSecret: SECRET,
      publicUrl: PUBLIC_URL,
    });
    const projectsFeature = createProjectsFeature({
      db: database.db,
      sessionReader: accounts.sessionReader,
      agentAuthenticator: async () => null,
      sessionGate: async () => true,
    });
    app = createApp({
      features: [accounts, projectsFeature],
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
      await tx.execute(sql`delete from work_sessions`);
      await tx.execute(sql`delete from runs`);
      await tx.execute(sql`delete from project_activity`);
      await tx.execute(sql`delete from issue_comments`);
      await tx.execute(sql`delete from agents`);
      await tx.execute(sql`delete from issues`);
      await tx.execute(sql`delete from project_access_grants`);
      await tx.execute(sql`delete from projects`);
      await tx.execute(sql`delete from workspace_events`);
      await tx.execute(sql`delete from workspace_invitations`);
      await tx.execute(sql`delete from workspace_memberships`);
      await tx.execute(sql`delete from workspaces`);
      await tx.execute(sql`delete from browser_sessions`);
      await tx.execute(sql`delete from instance_setup`);
      await tx.execute(sql`delete from instance_settings`);
      await tx.execute(sql`delete from email_verification_tokens`);
      await tx.execute(sql`delete from humans`);
    });
  });

  async function readyApp(projectName = "Telemetry Project") {
    await bootstrapAdmin(app);
    const id = await adminId();
    const workspaceId = await personalWorkspaceId(id);
    const adminCookie = await cookieFor(app, EMAIL, PASSWORD);
    const project = await createProject(app, adminCookie, workspaceId, projectName);
    return { admin: { id, email: EMAIL }, adminCookie, workspaceId, project };
  }

  it("aggregates mixed null and reported telemetry, windows, retries, and send-backs", async () => {
    const { admin, adminCookie, workspaceId, project } = await readyApp();
    const issueA = await createIssue(app, adminCookie, project.id, "Issue A");
    const issueB = await createIssue(app, adminCookie, project.id, "Issue B");
    const issueC = await createIssue(app, adminCookie, project.id, "Issue C");
    const { agentId, runId } = await createAgentRun(workspaceId, admin.id);

    await insertSession({
      agentId,
      runId,
      workspaceId,
      issueId: issueA.id,
      createdAt: daysAgo(1),
      inputTokens: 100,
      outputTokens: 20,
      costUsdMicros: 1_000_000,
    });
    await insertSession({
      agentId,
      runId,
      workspaceId,
      issueId: issueA.id,
      createdAt: daysAgo(2),
      inputTokens: 50,
      costUsdMicros: 2_000_000,
    });
    await insertSession({
      agentId,
      runId,
      workspaceId,
      issueId: issueA.id,
      createdAt: daysAgo(3),
    });
    await insertSession({
      agentId,
      runId,
      workspaceId,
      issueId: issueB.id,
      createdAt: daysAgo(2),
      outputTokens: 5,
    });
    await insertSession({
      agentId,
      runId,
      workspaceId,
      issueId: issueC.id,
      createdAt: daysAgo(12),
      inputTokens: 7,
      outputTokens: 7,
      costUsdMicros: 7,
    });
    await insertSession({
      agentId,
      runId,
      workspaceId,
      issueId: issueC.id,
      createdAt: daysAgo(14),
      inputTokens: 3,
      outputTokens: 3,
      costUsdMicros: 3,
    });
    await insertSession({
      agentId,
      runId,
      workspaceId,
      issueId: issueC.id,
      createdAt: daysAgo(45),
    });

    // A real review -> todo send-back through the API, plus a non-review edit
    // created by moving the issue into review first.
    const reviewRes = await patchJson(
      app,
      `/api/issues/${issueA.id}`,
      { status: "review" satisfies IssueStatus },
      adminCookie,
    );
    expect(reviewRes.status).toBe(200);
    const sendBackRes = await postJson(
      app,
      `/api/issues/${issueA.id}/send-back`,
      { body: "Please revise the implementation." },
      adminCookie,
    );
    expect(sendBackRes.status).toBe(200);

    await insertActivity({
      projectId: project.id,
      issueId: issueB.id,
      actorHumanId: admin.id,
      createdAt: daysAgo(12),
      detail: {
        kind: "issue_edited",
        changes: [{ kind: "status", from: "review", to: "todo" }],
      },
    });
    await insertActivity({
      projectId: project.id,
      issueId: issueC.id,
      actorHumanId: admin.id,
      createdAt: daysAgo(45),
      detail: {
        kind: "issue_edited",
        changes: [{ kind: "status", from: "review", to: "todo" }],
      },
    });
    await insertActivity({
      projectId: project.id,
      issueId: issueB.id,
      actorHumanId: admin.id,
      createdAt: daysAgo(1),
      detail: {
        kind: "issue_edited",
        changes: [{ kind: "priority", from: "medium", to: "high" }],
      },
    });

    expect(await telemetry(app, adminCookie, project.id, "7d")).toEqual({
      projectId: project.id,
      window: "7d",
      inputTokensSum: 150,
      outputTokensSum: 25,
      costUsdMicrosSum: 3_000_000,
      reportedSessionsCount: 3,
      totalSessionsCount: 4,
      sendBackCount: 1,
      retryCount: 2,
    });
    expect(await telemetry(app, adminCookie, project.id)).toEqual({
      projectId: project.id,
      window: "30d",
      inputTokensSum: 160,
      outputTokensSum: 35,
      costUsdMicrosSum: 3_000_010,
      reportedSessionsCount: 5,
      totalSessionsCount: 6,
      sendBackCount: 2,
      retryCount: 3,
    });
    expect(await telemetry(app, adminCookie, project.id, "all")).toEqual({
      projectId: project.id,
      window: "all",
      inputTokensSum: 160,
      outputTokensSum: 35,
      costUsdMicrosSum: 3_000_010,
      reportedSessionsCount: 5,
      totalSessionsCount: 7,
      sendBackCount: 3,
      retryCount: 4,
    });
  });

  it("returns null sums when no session reported telemetry, never zero", async () => {
    const { admin, adminCookie, workspaceId, project } = await readyApp("Zero Reported");
    const issue = await createIssue(app, adminCookie, project.id, "Unreported issue");
    const { agentId, runId } = await createAgentRun(workspaceId, admin.id);
    await insertSession({
      agentId,
      runId,
      workspaceId,
      issueId: issue.id,
      createdAt: daysAgo(1),
    });

    expect(await telemetry(app, adminCookie, project.id, "30d")).toEqual({
      projectId: project.id,
      window: "30d",
      inputTokensSum: null,
      outputTokensSum: null,
      costUsdMicrosSum: null,
      reportedSessionsCount: 0,
      totalSessionsCount: 1,
      sendBackCount: 0,
      retryCount: 0,
    });

    const empty = await createProject(app, adminCookie, workspaceId, "No Sessions");
    expect(await telemetry(app, adminCookie, empty.id, "all")).toEqual({
      projectId: empty.id,
      window: "all",
      inputTokensSum: null,
      outputTokensSum: null,
      costUsdMicrosSum: null,
      reportedSessionsCount: 0,
      totalSessionsCount: 0,
      sendBackCount: 0,
      retryCount: 0,
    });
  });

  it("requires project Read access and rejects an invalid window", async () => {
    const { admin, adminCookie, workspaceId, project } = await readyApp("Access");
    const issue = await createIssue(app, adminCookie, project.id, "Access issue");
    const { agentId, runId } = await createAgentRun(workspaceId, admin.id);
    await insertSession({
      agentId,
      runId,
      workspaceId,
      issueId: issue.id,
      createdAt: daysAgo(1),
      inputTokens: 10,
      outputTokens: 5,
      costUsdMicros: 100,
    });

    const outsider = await insertHuman("telemetry-outsider@example.com");
    const outsiderCookie = await sessionFor(outsider.id);
    await expectProblem(
      await getJson(app, `/api/projects/${project.id}/telemetry`, outsiderCookie),
      404,
      "project_not_found",
    );
    await expectProblem(
      await getJson(app, `/api/projects/${project.id}/telemetry`),
      401,
      "not_signed_in",
    );
    await expectProblem(
      await getJson(app, `/api/projects/${project.id}/telemetry?window=1y`, adminCookie),
      400,
      "validation_failed",
    );

    const reader = await insertHuman("telemetry-reader@example.com");
    const readerCookie = await sessionFor(reader.id);
    const sharedWorkspaceId = randomUUID();
    await database.db.transaction(async (tx) => {
      await tx.insert(workspaces).values({
        id: sharedWorkspaceId,
        kind: "shared",
        name: "Telemetry Shared",
        personalOwnerHumanId: null,
      });
      await tx.insert(workspaceMemberships).values([
        { id: randomUUID(), workspaceId: sharedWorkspaceId, humanId: admin.id, isOwner: true },
        { id: randomUUID(), workspaceId: sharedWorkspaceId, humanId: reader.id, isOwner: false },
      ]);
    });
    const sharedProject = await createProject(app, adminCookie, sharedWorkspaceId, "Shared Access");
    await expectProblem(
      await getJson(app, `/api/projects/${sharedProject.id}/telemetry`, readerCookie),
      404,
      "project_not_found",
    );
    await database.db.insert(projectAccessGrants).values({
      id: randomUUID(),
      projectId: sharedProject.id,
      humanId: reader.id,
      level: "read",
      grantedByHumanId: admin.id,
    });
    expect(await telemetry(app, readerCookie, sharedProject.id, "30d")).toEqual({
      projectId: sharedProject.id,
      window: "30d",
      inputTokensSum: null,
      outputTokensSum: null,
      costUsdMicrosSum: null,
      reportedSessionsCount: 0,
      totalSessionsCount: 0,
      sendBackCount: 0,
      retryCount: 0,
    });
  });
});
