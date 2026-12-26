import { randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  type AgentIdentity,
  Issue,
  Problem,
  Project,
  ProjectAccessLevel,
  ProjectsResponse,
  WorkspaceKind,
} from "@orrery/contract";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentApiKeys,
  agents,
  browserSessions,
  humans,
  projectAccessGrants,
  projects,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import { createDb, type Database } from "../../platform/db.ts";
import type { ToolHandler, ToolRegistrar } from "../../platform/feature.ts";
import { createApp } from "../../platform/http.ts";
import { createLogger } from "../../platform/log.ts";
import { migrate } from "../../platform/migrate.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { createAccountsFeature } from "../accounts/index.ts";
import { createProjectsFeature } from "./index.ts";
import { createProjectsMcp } from "./mcp.ts";

const SECRET = "correct horse battery staple staple";
const EMAIL = "admin@example.com";
const PASSWORD = "first-admin-password";
const PUBLIC_URL = "http://orrery.test";
const AGENT_TOKEN = "agent-intake-test-token";
const silentLogger = createLogger("error");

let pg: StartedPostgreSqlContainer;
let database: Database;
let app: ReturnType<typeof createApp>;
let adminCookie: string;
let personalWorkspaceId: string;
let adminHumanId: string;
let service: ReturnType<typeof createProjectsFeature>["service"];
let currentAgent: AgentIdentity | null = null;

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

async function api(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string;
    bearer?: string;
  } = {},
): Promise<Response> {
  const headers = new Headers();
  if (options.cookie !== undefined) headers.set("cookie", options.cookie);
  if (options.bearer !== undefined) headers.set("authorization", `Bearer ${options.bearer}`);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  return app.request(path, {
    method: options.method ?? "GET",
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

async function expectProblem(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toBe("application/problem+json");
  expect(Problem.parse(await response.json())).toMatchObject({ status, code });
}

async function createProject(workspaceId: string, name: string, key?: string): Promise<Project> {
  const response = await api(`/api/workspaces/${workspaceId}/projects`, {
    method: "POST",
    cookie: adminCookie,
    body: { name, ...(key === undefined ? {} : { key }) },
  });
  expect(response.status).toBe(201);
  return Project.parse(await response.json());
}

async function createHuman(prefix: string): Promise<{ id: string; cookie: string }> {
  const id = randomUUID();
  await database.db.insert(humans).values({
    id,
    email: `${prefix}-${id}@example.com`,
    passwordHash: "x",
  });
  const token = randomUUID();
  await database.db.insert(browserSessions).values({
    id: randomUUID(),
    humanId: id,
    tokenHash: tokenHash(token),
    createdAt: sql`statement_timestamp()`,
    expiresAt: sql`statement_timestamp() + interval '1 hour'`,
  });
  return { id, cookie: `orrery_session=${token}` };
}

async function agentForProject(
  workspaceId: string,
  project: Project,
  level: ProjectAccessLevel = "contribute",
): Promise<AgentIdentity> {
  const agentId = randomUUID();
  await database.db.insert(agents).values({
    id: agentId,
    humanId: adminHumanId,
    name: `intake-agent-${agentId}`,
  });
  await database.db.insert(agentApiKeys).values({
    id: randomUUID(),
    agentId,
    workspaceId,
    createdByHumanId: adminHumanId,
    validity: "never",
    tokenHash: `test-hash-${agentId}`,
  });
  currentAgent = {
    agentId,
    name: "Intake worker",
    humanId: adminHumanId,
    keyId: randomUUID(),
    workspaceId,
    validity: "never",
    projects: [{ projectId: project.id, projectName: project.name, level }],
  };
  return currentAgent;
}

async function createIssueViaApi(
  projectId: string,
  input: { title: string; status?: string },
  auth: { cookie?: string; bearer?: string },
): Promise<Issue> {
  const response = await api(`/api/projects/${projectId}/issues`, {
    method: "POST",
    body: input,
    ...auth,
  });
  expect(response.status).toBe(201);
  return Issue.parse(await response.json());
}

async function setIntakeStatus(projectId: string, status: string, cookie: string) {
  return api(`/api/projects/${projectId}/agent-intake-status`, {
    method: "PATCH",
    cookie,
    body: { agentIntakeStatus: status },
  });
}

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
    agentAuthenticator: async (request) =>
      request.headers.get("authorization") === `Bearer ${AGENT_TOKEN}` ? currentAgent : null,
    sessionGate: async () => true,
  });
  service = projectsFeature.service;
  app = createApp({
    features: [accounts, projectsFeature],
    publicUrl: PUBLIC_URL,
    log: silentLogger,
  });

  const boot = await api("/api/setup/admin", {
    method: "POST",
    body: { secret: SECRET, email: EMAIL, password: PASSWORD },
  });
  if (boot.status !== 201) throw new Error(`admin bootstrap failed: ${boot.status}`);
  const login = await api("/api/auth/login", {
    method: "POST",
    body: { email: EMAIL, password: PASSWORD },
  });
  if (login.status !== 200) throw new Error(`admin login failed: ${login.status}`);
  const raw = login.headers
    .getSetCookie()
    .find((entry) => entry.startsWith("orrery_session="))
    ?.split(";")[0];
  if (raw === undefined) throw new Error("the session cookie was not set");
  adminCookie = raw;

  const [admin] = await database.db
    .select({ id: humans.id })
    .from(humans)
    .where(eq(humans.email, EMAIL));
  if (admin === undefined) throw new Error("the administrator was not found");
  adminHumanId = admin.id;

  const [personal] = await database.db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.personalOwnerHumanId, adminHumanId));
  if (personal === undefined) throw new Error("the personal workspace was not found");
  personalWorkspaceId = personal.id;
}, 120_000);

afterAll(async () => {
  await database?.sql.end();
  await pg?.stop();
});

afterEach(async () => {
  currentAgent = null;
  await database.db.transaction(async (tx) => {
    await tx.execute(sql`delete from work_sessions`);
    await tx.execute(sql`delete from runs`);
    await tx.execute(sql`delete from project_activity`);
    await tx.execute(sql`delete from issue_labels`);
    await tx.execute(sql`delete from issues`);
    await tx.execute(sql`delete from project_access_grants`);
    await tx.execute(sql`delete from project_access_events`);
    await tx.execute(sql`delete from projects`);
    await tx.execute(sql`delete from agent_api_keys`);
    await tx.execute(sql`delete from agents`);
    await tx.execute(sql`delete from workspace_events`);
    await tx.execute(sql`delete from workspace_memberships`);
    await tx.execute(sql`delete from workspaces where id <> ${personalWorkspaceId}`);
    await tx.execute(sql`delete from browser_sessions where human_id <> ${adminHumanId}`);
    await tx.execute(sql`delete from humans where id <> ${adminHumanId}`);
  });
});

describe("safe agent intake default", () => {
  it("creates new projects with backlog intake and exposes it on reads and updates", async () => {
    const project = await createProject(personalWorkspaceId, "Intake Default", "INT");
    expect(project.agentIntakeStatus).toBe("backlog");

    const fetched = await api(`/api/projects/${project.id}`, { cookie: adminCookie });
    expect(fetched.status).toBe(200);
    expect(Project.parse(await fetched.json()).agentIntakeStatus).toBe("backlog");

    const listed = await api(`/api/workspaces/${personalWorkspaceId}/projects`, {
      cookie: adminCookie,
    });
    expect(listed.status).toBe(200);
    const listedProjects = ProjectsResponse.parse(await listed.json());
    expect(listedProjects.find((candidate) => candidate.id === project.id)?.agentIntakeStatus).toBe(
      "backlog",
    );

    const [row] = await database.db
      .select({ agentIntakeStatus: projects.agentIntakeStatus })
      .from(projects)
      .where(eq(projects.id, project.id));
    expect(row?.agentIntakeStatus).toBe("backlog");
  });

  it("defaults issues by actor, respects explicit status, and follows the project setting", async () => {
    const project = await createProject(personalWorkspaceId, "Intake Behavior", "BEH");
    const agent = await agentForProject(personalWorkspaceId, project);

    const humanOmitted = await createIssueViaApi(
      project.id,
      { title: "Human omitted" },
      { cookie: adminCookie },
    );
    expect(humanOmitted.status).toBe("todo");
    expect(humanOmitted.createdBy).toMatchObject({ humanId: adminHumanId });

    const agentOmittedBacklog = await createIssueViaApi(
      project.id,
      { title: "Agent omitted in backlog mode" },
      { bearer: AGENT_TOKEN },
    );
    expect(agentOmittedBacklog.status).toBe("backlog");
    expect(agentOmittedBacklog.createdBy).toMatchObject({ agentId: agent.agentId });

    const agentExplicitTodo = await createIssueViaApi(
      project.id,
      { title: "Agent explicit todo", status: "todo" },
      { bearer: AGENT_TOKEN },
    );
    expect(agentExplicitTodo.status).toBe("todo");

    const humanExplicitBacklog = await createIssueViaApi(
      project.id,
      { title: "Human explicit backlog", status: "backlog" },
      { cookie: adminCookie },
    );
    expect(humanExplicitBacklog.status).toBe("backlog");

    const changed = await setIntakeStatus(project.id, "todo", adminCookie);
    expect(changed.status).toBe(200);
    expect(Project.parse(await changed.json())).toMatchObject({
      id: project.id,
      agentIntakeStatus: "todo",
    });

    const agentOmittedTodo = await createIssueViaApi(
      project.id,
      { title: "Agent omitted in todo mode" },
      { bearer: AGENT_TOKEN },
    );
    expect(agentOmittedTodo.status).toBe("todo");
    expect(agentOmittedTodo.createdBy).toMatchObject({ agentId: agent.agentId });

    const agentExplicitBacklog = await createIssueViaApi(
      project.id,
      { title: "Agent explicit backlog", status: "backlog" },
      { bearer: AGENT_TOKEN },
    );
    expect(agentExplicitBacklog.status).toBe("backlog");

    const humanStillTodo = await createIssueViaApi(
      project.id,
      { title: "Human still todo" },
      { cookie: adminCookie },
    );
    expect(humanStillTodo.status).toBe("todo");

    const unchanged = await setIntakeStatus(project.id, "todo", adminCookie);
    expect(unchanged.status).toBe(200);
    expect(Project.parse(await unchanged.json()).agentIntakeStatus).toBe("todo");
  });

  it("uses the project agent intake default for MCP create_issue and honors explicit status", async () => {
    const project = await createProject(personalWorkspaceId, "Intake MCP", "MCP");
    const agent = await agentForProject(personalWorkspaceId, project);
    const handlers = new Map<string, ToolHandler>();
    const registrar: ToolRegistrar = {
      registerTool(tool, handler) {
        handlers.set(tool.name, handler);
      },
    };
    createProjectsMcp(service, async () => agent)(
      registrar,
      new Request(`${PUBLIC_URL}/mcp`, { headers: { authorization: `Bearer ${AGENT_TOKEN}` } }),
    );
    const createIssue = handlers.get("create_issue");
    if (createIssue === undefined) throw new Error("create_issue was not registered");

    const omitted = await createIssue({ projectId: project.id, title: "MCP omitted" });
    expect(omitted.isError).not.toBe(true);
    expect(Issue.parse(field(omitted.structuredContent, "issue"))).toMatchObject({
      status: "backlog",
      createdBy: { agentId: agent.agentId },
    });

    const explicit = await createIssue({
      projectId: project.id,
      title: "MCP explicit todo",
      status: "todo",
    });
    expect(explicit.isError).not.toBe(true);
    expect(Issue.parse(field(explicit.structuredContent, "issue")).status).toBe("todo");

    const changed = await setIntakeStatus(project.id, "todo", adminCookie);
    expect(changed.status).toBe(200);
    const omittedAfterChange = await createIssue({
      projectId: project.id,
      title: "MCP omitted after change",
    });
    expect(omittedAfterChange.isError).not.toBe(true);
    expect(Issue.parse(field(omittedAfterChange.structuredContent, "issue")).status).toBe("todo");
  });

  it("requires a human project manager to change agent intake and rejects agents", async () => {
    const workspaceId = randomUUID();
    const manager = await createHuman("manager");
    const contributor = await createHuman("contributor");
    const reader = await createHuman("reader");
    const outsider = await createHuman("outsider");

    await database.db.transaction(async (tx) => {
      await tx.insert(workspaces).values({
        id: workspaceId,
        kind: WorkspaceKind.enum.shared,
        name: "Intake Permissions",
        personalOwnerHumanId: null,
      });
      await tx.insert(workspaceMemberships).values([
        { id: randomUUID(), workspaceId, humanId: adminHumanId, isOwner: true },
        { id: randomUUID(), workspaceId, humanId: manager.id, isOwner: false },
        { id: randomUUID(), workspaceId, humanId: contributor.id, isOwner: false },
        { id: randomUUID(), workspaceId, humanId: reader.id, isOwner: false },
      ]);
    });

    const project = await createProject(workspaceId, "Intake Permissions Project", "PRM");
    await database.db.insert(projectAccessGrants).values([
      {
        id: randomUUID(),
        projectId: project.id,
        humanId: manager.id,
        level: ProjectAccessLevel.enum.manage,
        grantedByHumanId: adminHumanId,
      },
      {
        id: randomUUID(),
        projectId: project.id,
        humanId: contributor.id,
        level: ProjectAccessLevel.enum.contribute,
        grantedByHumanId: adminHumanId,
      },
      {
        id: randomUUID(),
        projectId: project.id,
        humanId: reader.id,
        level: ProjectAccessLevel.enum.read,
        grantedByHumanId: adminHumanId,
      },
    ]);

    await agentForProject(workspaceId, project, ProjectAccessLevel.enum.manage);

    const anonymous = await api(`/api/projects/${project.id}/agent-intake-status`, {
      method: "PATCH",
      body: { agentIntakeStatus: "todo" },
    });
    await expectProblem(anonymous, 401, "not_signed_in");

    const agentAttempt = await api(`/api/projects/${project.id}/agent-intake-status`, {
      method: "PATCH",
      bearer: AGENT_TOKEN,
      body: { agentIntakeStatus: "todo" },
    });
    await expectProblem(agentAttempt, 401, "not_signed_in");

    const outsiderAttempt = await setIntakeStatus(project.id, "todo", outsider.cookie);
    await expectProblem(outsiderAttempt, 404, "project_not_found");

    const readerAttempt = await setIntakeStatus(project.id, "todo", reader.cookie);
    await expectProblem(readerAttempt, 403, "insufficient_project_access");

    const contributorAttempt = await setIntakeStatus(project.id, "todo", contributor.cookie);
    await expectProblem(contributorAttempt, 403, "insufficient_project_access");

    const [beforeManager] = await database.db
      .select({ agentIntakeStatus: projects.agentIntakeStatus })
      .from(projects)
      .where(eq(projects.id, project.id));
    expect(beforeManager?.agentIntakeStatus).toBe("backlog");

    const invalid = await setIntakeStatus(project.id, "invalid", manager.cookie);
    await expectProblem(invalid, 400, "validation_failed");

    const managerAttempt = await setIntakeStatus(project.id, "todo", manager.cookie);
    expect(managerAttempt.status).toBe(200);
    expect(Project.parse(await managerAttempt.json()).agentIntakeStatus).toBe("todo");

    const [row] = await database.db
      .select({ agentIntakeStatus: projects.agentIntakeStatus })
      .from(projects)
      .where(eq(projects.id, project.id));
    expect(row?.agentIntakeStatus).toBe("todo");

    const ownerAttempt = await setIntakeStatus(project.id, "backlog", adminCookie);
    expect(ownerAttempt.status).toBe(200);
    expect(Project.parse(await ownerAttempt.json()).agentIntakeStatus).toBe("backlog");

    const missing = await setIntakeStatus(randomUUID(), "todo", manager.cookie);
    await expectProblem(missing, 404, "project_not_found");
  });
});
