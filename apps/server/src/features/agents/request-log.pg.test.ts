import { randomBytes, randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  AgentKeyRequestsResponse,
  CreateAgentKeyResponse,
  HistoryResponse,
  Issue,
  Problem,
} from "@orrery/contract";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentApiKeyRateWindows,
  agentApiKeyRequests,
  agentKeyEvents,
  browserSessions,
  humans,
  projectAccessGrants,
  projects,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import type { ApiKeyRateLimits } from "../../platform/api-key.ts";
import { createDb, type Database } from "../../platform/db.ts";
import { createApp } from "../../platform/http.ts";
import { createLogger, type Logger } from "../../platform/log.ts";
import { migrate } from "../../platform/migrate.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { createAccountsFeature } from "../accounts/index.ts";
import { createHistoryFeature } from "../history/index.ts";
import { createProjectsFeature, type WorkSessionGate } from "../projects/index.ts";
import { createSessionsFeature } from "../work-sessions/index.ts";
import {
  createAgentsFeature,
  type AgentAuthenticator,
  type AgentsFeature,
} from "../agents/index.ts";

const SECRET = "correct horse battery staple staple";
const ADMIN_EMAIL = "request-log-admin@example.com";
const ADMIN_PASSWORD = "request-log-admin-password";
const PUBLIC_URL = "http://localhost";
const silentLogger: Logger = createLogger("error");
const SENSITIVE_QUERY = "QUERY_SECRET_TOKEN_123";
const SENSITIVE_BODY = "BODY_SECRET_TOKEN_456";
const SENSITIVE_TOOL_ARG = "TOOL_ARG_SECRET_TOKEN_789";

const atLeast = (actual: string, required: string) =>
  ["read", "contribute", "manage"].indexOf(actual) >=
  ["read", "contribute", "manage"].indexOf(required);

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function idOf(value: unknown, what: string): string {
  const id = field(value, "id");
  if (typeof id !== "string") throw new Error(`missing ${what} id`);
  return id;
}

async function expectProblem(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toBe("application/problem+json");
  expect(Problem.parse(await res.json())).toMatchObject({ status, code });
}

let pg: StartedPostgreSqlContainer;
let database: Database;
let cookie: string;
let adminHumanId: string;
let workspaceId: string;
let projectId: string;

interface TestApp {
  app: Hono;
  agentsFeature: AgentsFeature;
}

function makeApp(limits?: ApiKeyRateLimits): TestApp {
  const accounts = createAccountsFeature({
    db: database.db,
    setupSecret: SECRET,
    publicUrl: PUBLIC_URL,
  });
  let liveAuthenticator: AgentAuthenticator | undefined;
  const agentAuthenticator: AgentAuthenticator = (request) => {
    if (liveAuthenticator === undefined) throw new Error("authenticator not wired");
    return liveAuthenticator(request);
  };
  let gate: WorkSessionGate | undefined;
  const projectsFeature = createProjectsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    agentAuthenticator,
    sessionGate: (tx, agentId, wsId, issueId) => {
      if (gate === undefined) throw new Error("gate not wired");
      return gate(tx, agentId, wsId, issueId);
    },
  });
  const agentsFeature = createAgentsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    projectAccessCeiling: (tx, wsId, hid, pids) =>
      projectsFeature.projectAccessCeiling(tx, wsId, hid, pids),
    projectAccessAtLeast: atLeast,
    ...(limits === undefined ? {} : { apiKeyRateLimits: limits }),
  });
  liveAuthenticator = agentsFeature.authenticator;
  const sessionsFeature = createSessionsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    authenticate: agentAuthenticator,
    projectAccessCeiling: (tx, wsId, hid, pids) =>
      projectsFeature.projectAccessCeiling(tx, wsId, hid, pids),
    projectAccessAtLeast: atLeast,
    listIssues: (actor, pid) => projectsFeature.service.listIssues(actor, pid),
  });
  gate = (tx, agentId, wsId, issueId) =>
    sessionsFeature.agentHoldsSession(tx, agentId, wsId, issueId);

  const app = createApp({
    features: [
      accounts,
      projectsFeature,
      agentsFeature,
      sessionsFeature,
      createHistoryFeature({
        db: database.db,
        sessionReader: accounts.sessionReader,
        projectAccessCeiling: (tx, wsId, hid, pids) =>
          projectsFeature.projectAccessCeiling(tx, wsId, hid, pids),
      }),
    ],
    publicUrl: PUBLIC_URL,
    log: silentLogger,
  });
  return { app, agentsFeature };
}

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18").start();
  database = createDb(pg.getConnectionUri());
  const migrationsDir = new URL("../../../../../db/migrations", import.meta.url).pathname;
  await migrate(database.sql, migrationsDir);

  const { app } = makeApp();
  const setup = await app.request("/api/setup/admin", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: SECRET, email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  });
  if (setup.status !== 201) throw new Error(`setup failed with ${setup.status}`);
  const login = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  });
  if (login.status !== 200) throw new Error(`login failed with ${login.status}`);
  const sessionCookie = login.headers
    .getSetCookie()
    .find((candidate) => candidate.startsWith("orrery_session="))
    ?.split(";")[0];
  if (sessionCookie === undefined) throw new Error("no session cookie");
  cookie = sessionCookie;

  const [admin] = await database.db.select().from(humans).where(eq(humans.email, ADMIN_EMAIL));
  if (admin === undefined) throw new Error("admin not created");
  adminHumanId = admin.id;
  const [workspace] = await database.db
    .select()
    .from(workspaces)
    .where(eq(workspaces.personalOwnerHumanId, adminHumanId));
  if (workspace === undefined) throw new Error("personal workspace not created");
  workspaceId = workspace.id;

  const created = await app.request(`/api/workspaces/${workspaceId}/projects`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ name: "Request log project" }),
  });
  if (created.status !== 201) throw new Error(`project creation failed with ${created.status}`);
  projectId = idOf(await created.json(), "project");
}, 120_000);

afterAll(async () => {
  await database?.sql.end();
  await pg?.stop();
});

afterEach(async () => {
  await database.db.transaction(async (tx) => {
    await tx.execute(sql`delete from agent_api_key_requests`);
    await tx.execute(sql`delete from agent_api_key_rate_windows`);
    await tx.execute(sql`delete from agent_key_events`);
    await tx.execute(sql`delete from agent_api_key_projects`);
    await tx.execute(sql`delete from agent_api_keys`);
    await tx.execute(sql`delete from issue_comments`);
    await tx.execute(sql`delete from issue_dependencies`);
    await tx.execute(sql`delete from issue_labels`);
    await tx.execute(sql`delete from project_activity`);
    await tx.execute(sql`delete from issues`);
    await tx.execute(sql`delete from project_access_events`);
    await tx.execute(sql`delete from project_access_grants`);
    await tx.execute(sql`delete from projects where id <> ${projectId}`);
    await tx.execute(sql`delete from workspace_events`);
    await tx.execute(sql`delete from workspace_memberships`);
    await tx.execute(sql`delete from workspaces where id <> ${workspaceId}`);
    await tx.execute(sql`delete from agents`);
    await tx.execute(sql`delete from browser_sessions where human_id <> ${adminHumanId}`);
    await tx.execute(sql`delete from humans where id <> ${adminHumanId}`);
  });
});

const postJson = async (
  app: Hono,
  path: string,
  body: unknown,
  auth?: { cookie?: string; bearer?: string },
): Promise<Response> =>
  app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(auth?.cookie ? { cookie: auth.cookie } : {}),
      ...(auth?.bearer ? { authorization: `Bearer ${auth.bearer}` } : {}),
    },
    body: JSON.stringify(body),
  });

const getJson = async (
  app: Hono,
  path: string,
  auth?: { cookie?: string; bearer?: string },
): Promise<Response> =>
  app.request(path, {
    headers: {
      ...(auth?.cookie ? { cookie: auth.cookie } : {}),
      ...(auth?.bearer ? { authorization: `Bearer ${auth.bearer}` } : {}),
    },
  });

async function fixture(limits?: ApiKeyRateLimits) {
  const { app, agentsFeature } = makeApp(limits);
  const agentRes = await postJson(
    app,
    "/api/agents",
    { name: `req-agent-${randomUUID()}` },
    { cookie },
  );
  expect(agentRes.status).toBe(201);
  const agentId = idOf(await agentRes.json(), "agent");
  const keyRes = await postJson(
    app,
    "/api/agents/keys",
    {
      agentId,
      workspaceId,
      validity: "90",
      projects: [{ projectId, level: "contribute" }],
    },
    { cookie },
  );
  expect(keyRes.status).toBe(201);
  const issued = CreateAgentKeyResponse.parse(await keyRes.json());
  return {
    app,
    agentsFeature,
    agentId,
    keyId: issued.key.id,
    secret: issued.secret,
  };
}

async function createIssue(app: Hono, title: string): Promise<Issue> {
  const res = await postJson(app, `/api/projects/${projectId}/issues`, { title }, { cookie });
  expect(res.status).toBe(201);
  return Issue.parse(await res.json());
}

async function mcpTool(app: Hono, secret: string, name: string, args: Record<string, unknown>) {
  const response = await app.request("/mcp", {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: randomUUID(),
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const responseCopy = response.clone();
  const text = await response.text();
  let payload: unknown = undefined;
  try {
    if (response.headers.get("content-type")?.startsWith("application/json")) {
      payload = JSON.parse(text);
    } else {
      const line = text
        .split("\n")
        .find((part) => part.startsWith("data: ") || part.trimStart().startsWith("{"));
      if (line !== undefined) {
        payload = JSON.parse(line.startsWith("data: ") ? line.slice(6) : line);
      }
    }
  } catch {
    payload = undefined;
  }
  return { response: responseCopy, text, payload };
}

async function rowsForKey(keyId: string) {
  return database.db
    .select()
    .from(agentApiKeyRequests)
    .where(eq(agentApiKeyRequests.keyId, keyId))
    .orderBy(desc(agentApiKeyRequests.createdAt), desc(agentApiKeyRequests.id));
}

async function listKeyRequests(app: Hono, keyId: string, query = "", sessionCookie = cookie) {
  const suffix = query === "" ? "" : `?${query}`;
  const res = await getJson(app, `/api/agents/keys/${keyId}/requests${suffix}`, {
    cookie: sessionCookie,
  });
  expect(res.status).toBe(200);
  return AgentKeyRequestsResponse.parse(await res.json());
}

async function listWorkspaceKeyRequests(
  app: Hono,
  wsId: string,
  keyId: string,
  query = "",
  sessionCookie = cookie,
) {
  const suffix = query === "" ? "" : `?${query}`;
  const res = await getJson(app, `/api/workspaces/${wsId}/agent-keys/${keyId}/requests${suffix}`, {
    cookie: sessionCookie,
  });
  expect(res.status).toBe(200);
  return AgentKeyRequestsResponse.parse(await res.json());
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
  if (human === undefined) throw new Error("human not created");
  return human;
}

async function createSession(humanId: string) {
  const token = randomBytes(32).toString("base64url");
  await database.db.insert(browserSessions).values({
    id: randomUUID(),
    humanId,
    tokenHash: tokenHash(token),
    expiresAt: sql`now() + interval '1 hour'`,
  });
  return `orrery_session=${token}`;
}

async function sharedWorkspace(name: string, ownerHumanId: string) {
  return database.db.transaction(async (tx) => {
    const [workspace] = await tx
      .insert(workspaces)
      .values({ id: randomUUID(), kind: "shared", name })
      .returning();
    if (workspace === undefined) throw new Error("workspace not created");
    await tx.insert(workspaceMemberships).values({
      id: randomUUID(),
      workspaceId: workspace.id,
      humanId: ownerHumanId,
      isOwner: true,
    });
    return workspace;
  });
}

async function membership(wsId: string, humanId: string, isOwner = false) {
  await database.db.insert(workspaceMemberships).values({
    id: randomUUID(),
    workspaceId: wsId,
    humanId,
    isOwner,
  });
}

async function projectFor(wsId: string, name: string, createdByHumanId: string) {
  const [row] = await database.db
    .insert(projects)
    .values({
      id: randomUUID(),
      workspaceId: wsId,
      name,
      key: `R${randomUUID().replaceAll("-", "").slice(0, 9).toUpperCase()}`,
      createdByHumanId,
    })
    .returning();
  if (row === undefined) throw new Error("project not created");
  return row;
}

async function grant(pId: string, humanId: string, level: "read" | "contribute" | "manage") {
  await database.db.insert(projectAccessGrants).values({
    id: randomUUID(),
    projectId: pId,
    humanId,
    level,
    grantedByHumanId: humanId,
  });
}

async function issueKeyFor(app: Hono, sessionCookie: string, wsId: string, pId: string) {
  const agentRes = await postJson(
    app,
    "/api/agents",
    { name: `req-agent-${randomUUID()}` },
    { cookie: sessionCookie },
  );
  expect(agentRes.status).toBe(201);
  const agentId = idOf(await agentRes.json(), "agent");
  const keyRes = await postJson(
    app,
    "/api/agents/keys",
    {
      agentId,
      workspaceId: wsId,
      validity: "90",
      projects: [{ projectId: pId, level: "contribute" }],
    },
    { cookie: sessionCookie },
  );
  expect(keyRes.status).toBe(201);
  const issued = CreateAgentKeyResponse.parse(await keyRes.json());
  return { agentId, keyId: issued.key.id, secret: issued.secret };
}

async function insertRequestRows(
  rows: {
    keyId: string;
    agentId: string;
    workspaceId: string;
    createdAt: Date;
    operation?: string;
    kind?: "read" | "write";
    statusCode?: number;
    errorCode?: string | null;
    transport?: "mcp" | "rest";
    durationMs?: number;
    id?: string;
  }[],
) {
  if (rows.length === 0) return;
  await database.db.insert(agentApiKeyRequests).values(
    rows.map((row) => ({
      id: row.id ?? randomUUID(),
      keyId: row.keyId,
      agentId: row.agentId,
      workspaceId: row.workspaceId,
      transport: row.transport ?? "rest",
      operation: row.operation ?? "GET /api/agents/me",
      kind: row.kind ?? "read",
      statusCode: row.statusCode ?? 200,
      errorCode: row.errorCode ?? null,
      durationMs: row.durationMs ?? 1,
      createdAt: row.createdAt,
    })),
  );
}

describe("API-key request activity logs on Postgres", () => {
  it("stores metadata only and leaves agent_key_events and workspace History untouched", async () => {
    const f = await fixture();

    const eventsBefore = await database.db
      .select()
      .from(agentKeyEvents)
      .where(eq(agentKeyEvents.keyId, f.keyId));
    expect(eventsBefore).toHaveLength(1);

    const readRes = await getJson(
      f.app,
      `/api/agents/me?secret=${encodeURIComponent(SENSITIVE_QUERY)}`,
      { bearer: f.secret },
    );
    expect(readRes.status).toBe(200);

    const issueRes = await postJson(
      f.app,
      `/api/projects/${projectId}/issues`,
      { title: `Title ${SENSITIVE_BODY}`, body: `Body ${SENSITIVE_BODY}` },
      { bearer: f.secret },
    );
    expect(issueRes.status).toBe(201);
    const createdIssue = Issue.parse(await issueRes.json());

    const mcp = await mcpTool(f.app, f.secret, "create_issue", {
      projectId,
      title: `MCP title ${SENSITIVE_TOOL_ARG}`,
    });
    expect(mcp.response.status).toBe(200);
    expect(field(field(mcp.payload, "result"), "isError")).not.toBe(true);

    const rows = await rowsForKey(f.keyId);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => row.operation))).toEqual(
      new Set(["GET /api/agents/me", "POST /api/projects/{projectId}/issues", "create_issue"]),
    );

    const expectedKeys = [
      "agentId",
      "createdAt",
      "durationMs",
      "errorCode",
      "id",
      "keyId",
      "kind",
      "operation",
      "statusCode",
      "transport",
      "workspaceId",
    ].toSorted();
    for (const row of rows) {
      expect(Object.keys(row).toSorted()).toEqual(expectedKeys);
      expect(row.keyId).toBe(f.keyId);
      expect(row.agentId).toBe(f.agentId);
      expect(row.workspaceId).toBe(workspaceId);
      expect(row.durationMs).toBeGreaterThanOrEqual(0);
      expect(row.createdAt).toBeInstanceOf(Date);
    }

    const serialized = JSON.stringify(rows);
    for (const sensitive of [
      SENSITIVE_QUERY,
      SENSITIVE_BODY,
      SENSITIVE_TOOL_ARG,
      f.secret,
      projectId,
      createdIssue.id,
    ]) {
      expect(serialized).not.toContain(sensitive);
    }

    const byOperation = new Map(rows.map((row) => [row.operation, row]));
    expect(byOperation.get("GET /api/agents/me")).toMatchObject({
      transport: "rest",
      kind: "read",
      statusCode: 200,
      errorCode: null,
    });
    expect(byOperation.get("POST /api/projects/{projectId}/issues")).toMatchObject({
      transport: "rest",
      kind: "write",
      statusCode: 201,
      errorCode: null,
    });
    expect(byOperation.get("create_issue")).toMatchObject({
      transport: "mcp",
      kind: "write",
      statusCode: 200,
      errorCode: null,
    });

    const eventsAfter = await database.db
      .select()
      .from(agentKeyEvents)
      .where(eq(agentKeyEvents.keyId, f.keyId));
    expect(eventsAfter).toHaveLength(1);

    const historyRes = await getJson(f.app, `/api/workspaces/${workspaceId}/history`, { cookie });
    expect(historyRes.status).toBe(200);
    const history = HistoryResponse.parse(await historyRes.json());
    expect(JSON.stringify(history)).not.toContain("GET /api/agents/me");
    const keyEvents = history.filter((event) => event.kind === "agent_key");
    expect(keyEvents).toHaveLength(1);
    expect(keyEvents[0]?.type).toBe("agent_key_created");
  });

  it("logs 429 throttles and MCP isError results inside HTTP 200 under filter=errors", async () => {
    const f = await fixture({ generalPerMinute: 1, safetyPerMinute: 10 });

    const ok = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
    expect(ok.status).toBe(200);
    const throttled = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
    await expectProblem(throttled, 429, "api_key_rate_limited");

    const rows = await rowsForKey(f.keyId);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      operation: "GET /api/agents/me",
      transport: "rest",
      kind: "read",
      statusCode: 429,
      errorCode: "api_key_rate_limited",
    });
    expect(rows[1]).toMatchObject({ statusCode: 200, errorCode: null });

    const errors = await listKeyRequests(f.app, f.keyId, "filter=errors");
    expect(errors.requests).toHaveLength(1);
    expect(errors.requests[0]).toMatchObject({
      statusCode: 429,
      errorCode: "api_key_rate_limited",
    });

    const issue = await createIssue(f.app, "MCP error probe");
    const toolError = await mcpTool(f.app, f.secret, "renew_claim", { issueId: issue.id });
    expect(toolError.response.status).toBe(200);
    expect(field(field(toolError.payload, "result"), "isError")).toBe(true);

    const latest = (await rowsForKey(f.keyId))[0];
    expect(latest).toMatchObject({
      transport: "mcp",
      operation: "renew_claim",
      kind: "write",
      statusCode: 200,
    });
    expect(latest?.errorCode).not.toBeNull();
    expect(["session_required", "mcp_tool_error"]).toContain(latest?.errorCode);

    const errorsAfter = await listKeyRequests(f.app, f.keyId, "filter=errors");
    expect(errorsAfter.requests.map((request) => request.operation)).toContain("renew_claim");
    expect(errorsAfter.requests).toHaveLength(2);

    const f2 = await fixture({ generalPerMinute: 10, safetyPerMinute: 1 });
    const issue2 = await createIssue(f2.app, "MCP throttle probe");
    const firstCall = await mcpTool(f2.app, f2.secret, "renew_claim", { issueId: issue2.id });
    expect(firstCall.response.status).toBe(200);
    const secondCall = await mcpTool(f2.app, f2.secret, "renew_claim", { issueId: issue2.id });
    await expectProblem(secondCall.response, 429, "api_key_rate_limited");

    const throttledMcp = (await rowsForKey(f2.keyId))[0];
    expect(throttledMcp).toMatchObject({
      transport: "mcp",
      operation: "renew_claim",
      kind: "write",
      statusCode: 429,
      errorCode: "api_key_rate_limited",
    });
  });

  it("filters all/writes/errors and paginates newest-first with opaque before cursors", async () => {
    const f = await fixture();
    const issue = await createIssue(f.app, "Filter probe");

    expect((await getJson(f.app, "/api/agents/me", { bearer: f.secret })).status).toBe(200);
    expect(
      (
        await postJson(
          f.app,
          `/api/projects/${projectId}/issues`,
          { title: "Write one" },
          { bearer: f.secret },
        )
      ).status,
    ).toBe(201);
    expect((await getJson(f.app, "/api/agents/me", { bearer: f.secret })).status).toBe(200);
    expect(
      (
        await postJson(
          f.app,
          `/api/issues/${issue.id}/work-sessions/renew`,
          {},
          { bearer: f.secret },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await postJson(
          f.app,
          `/api/projects/${projectId}/issues`,
          { title: "Write two" },
          { bearer: f.secret },
        )
      ).status,
    ).toBe(201);
    expect((await getJson(f.app, "/api/agents/me", { bearer: f.secret })).status).toBe(200);

    const all = await listKeyRequests(f.app, f.keyId, "filter=all&limit=50");
    expect(all.requests).toHaveLength(6);

    const writes = await listKeyRequests(f.app, f.keyId, "filter=writes&limit=50");
    expect(writes.requests).toHaveLength(3);
    expect(writes.requests.every((request) => request.kind === "write")).toBe(true);
    expect(new Set(writes.requests.map((request) => request.operation))).toEqual(
      new Set([
        "POST /api/projects/{projectId}/issues",
        "POST /api/issues/{issueId}/work-sessions/renew",
      ]),
    );

    const errors = await listKeyRequests(f.app, f.keyId, "filter=errors&limit=50");
    expect(errors.requests).toHaveLength(1);
    expect(errors.requests[0]).toMatchObject({
      operation: "POST /api/issues/{issueId}/work-sessions/renew",
      statusCode: 409,
      errorCode: "session_required",
    });

    // Deterministic insertion for cursor pagination on a separate key.
    const paged = await fixture();
    const baseMs = Date.now();
    const inserted = Array.from({ length: 5 }, (_, index) => ({
      id: randomUUID(),
      keyId: paged.keyId,
      agentId: paged.agentId,
      workspaceId,
      createdAt: new Date(baseMs - index * 60_000),
      operation: `GET /api/paged/${index}`,
    }));
    await insertRequestRows(inserted);

    const page1 = await listKeyRequests(paged.app, paged.keyId, "filter=all&limit=2");
    expect(page1.requests.map((request) => request.operation)).toEqual([
      "GET /api/paged/0",
      "GET /api/paged/1",
    ]);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await listKeyRequests(
      paged.app,
      paged.keyId,
      `filter=all&limit=2&before=${encodeURIComponent(page1.nextCursor ?? "")}`,
    );
    expect(page2.requests.map((request) => request.operation)).toEqual([
      "GET /api/paged/2",
      "GET /api/paged/3",
    ]);
    expect(page2.nextCursor).not.toBeNull();

    const page3 = await listKeyRequests(
      paged.app,
      paged.keyId,
      `filter=all&limit=2&before=${encodeURIComponent(page2.nextCursor ?? "")}`,
    );
    expect(page3.requests.map((request) => request.operation)).toEqual(["GET /api/paged/4"]);
    expect(page3.nextCursor).toBeNull();
    const pagedIds = [...page1.requests, ...page2.requests, ...page3.requests].map(
      (request) => request.id,
    );
    expect(new Set(pagedIds).size).toBe(pagedIds.length);

    const badCursor = await getJson(
      f.app,
      `/api/agents/keys/${f.keyId}/requests?before=not-a-cursor`,
      { cookie },
    );
    await expectProblem(badCursor, 400, "invalid_cursor");

    const badLimit = await getJson(f.app, `/api/agents/keys/${f.keyId}/requests?limit=101`, {
      cookie,
    });
    expect(badLimit.status).toBe(400);
    const badFilter = await getJson(f.app, `/api/agents/keys/${f.keyId}/requests?filter=secret`, {
      cookie,
    });
    expect(badFilter.status).toBe(400);
  });

  it("paginates rows within the same millisecond using microsecond cursor precision", async () => {
    const f = await fixture();
    const newerId = randomUUID();
    const olderId = randomUUID();
    await database.db.execute(sql`
      insert into agent_api_key_requests
        (id, key_id, agent_id, workspace_id, transport, operation, kind, status_code, error_code, duration_ms, created_at)
      values
        (${newerId}, ${f.keyId}, ${f.agentId}, ${workspaceId}, 'rest', 'GET /api/micro/newer', 'read', 200, null, 1, ${"2026-01-01T00:00:00.123456Z"}::timestamptz),
        (${olderId}, ${f.keyId}, ${f.agentId}, ${workspaceId}, 'rest', 'GET /api/micro/older', 'read', 200, null, 1, ${"2026-01-01T00:00:00.123100Z"}::timestamptz)
    `);

    const page1 = await listKeyRequests(f.app, f.keyId, "filter=all&limit=1");
    expect(page1.requests.map((request) => request.id)).toEqual([newerId]);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await listKeyRequests(
      f.app,
      f.keyId,
      `filter=all&limit=1&before=${encodeURIComponent(page1.nextCursor ?? "")}`,
    );
    expect(page2.requests.map((request) => request.id)).toEqual([olderId]);
    expect(page2.nextCursor).toBeNull();
  });

  it("prunes rows per key beyond 500 rows or 7 days, idempotently and per key", async () => {
    const f = await fixture();
    const other = await fixture();
    const baseMs = Date.now();

    const many = Array.from({ length: 505 }, (_, index) => ({
      id: randomUUID(),
      keyId: f.keyId,
      agentId: f.agentId,
      workspaceId,
      createdAt: new Date(baseMs - index * 1000),
    }));
    await insertRequestRows(many);
    await insertRequestRows(
      Array.from({ length: 3 }, (_, index) => ({
        id: randomUUID(),
        keyId: other.keyId,
        agentId: other.agentId,
        workspaceId,
        createdAt: new Date(baseMs - index * 1000),
      })),
    );

    await f.agentsFeature.service.sweepApiKeyRequests();

    const remaining = await rowsForKey(f.keyId);
    expect(remaining).toHaveLength(500);
    const remainingIds = new Set(remaining.map((row) => row.id));
    const newest500 = many.slice(0, 500).map((row) => row.id);
    const oldest5 = many.slice(500).map((row) => row.id);
    expect(newest500.every((id) => remainingIds.has(id))).toBe(true);
    expect(oldest5.some((id) => remainingIds.has(id))).toBe(false);
    expect(await rowsForKey(other.keyId)).toHaveLength(3);

    await f.agentsFeature.service.sweepApiKeyRequests();
    expect(await rowsForKey(f.keyId)).toHaveLength(500);

    const old = await fixture();
    const oldRows = Array.from({ length: 10 }, (_, index) => ({
      id: randomUUID(),
      keyId: old.keyId,
      agentId: old.agentId,
      workspaceId,
      createdAt: new Date(baseMs - 8 * 24 * 60 * 60 * 1000 - index * 1000),
    }));
    const recentRows = Array.from({ length: 2 }, (_, index) => ({
      id: randomUUID(),
      keyId: old.keyId,
      agentId: old.agentId,
      workspaceId,
      createdAt: new Date(baseMs - 6 * 24 * 60 * 60 * 1000 - index * 1000),
    }));
    await insertRequestRows([...oldRows, ...recentRows]);

    await old.agentsFeature.service.sweepApiKeyRequests();

    const oldRemaining = await rowsForKey(old.keyId);
    expect(oldRemaining).toHaveLength(2);
    const oldRemainingIds = new Set(oldRemaining.map((row) => row.id));
    expect(recentRows.every((row) => oldRemainingIds.has(row.id))).toBe(true);
    expect(oldRows.some((row) => oldRemainingIds.has(row.id))).toBe(false);
  });

  it("reports accurate lane quota, throttledLastHour, and rollover", async () => {
    const f = await fixture({ generalPerMinute: 3, safetyPerMinute: 2 });
    const issue = await createIssue(f.app, "Quota probe");
    const nowSec = Math.floor(Date.now() / 1000);

    const initial = await listKeyRequests(f.app, f.keyId);
    expect(initial.quota.general).toMatchObject({
      limit: 3,
      remaining: 3,
      throttledLastHour: false,
    });
    expect(initial.quota.general.resetAt).toBeGreaterThanOrEqual(nowSec);
    expect(initial.quota.sessionSafety).toMatchObject({
      limit: 2,
      remaining: 2,
      throttledLastHour: false,
    });

    for (const expectedRemaining of [2, 1, 0]) {
      const res = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
      expect(res.status).toBe(200);
      const quota = (await listKeyRequests(f.app, f.keyId)).quota;
      expect(quota.general.remaining).toBe(expectedRemaining);
      expect(quota.general.throttledLastHour).toBe(false);
    }

    const throttled = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
    await expectProblem(throttled, 429, "api_key_rate_limited");

    const afterThrottle = await listKeyRequests(f.app, f.keyId);
    expect(afterThrottle.quota.general).toMatchObject({
      limit: 3,
      remaining: 0,
      throttledLastHour: true,
    });
    const [windowRow] = await database.db
      .select()
      .from(agentApiKeyRateWindows)
      .where(
        and(eq(agentApiKeyRateWindows.keyId, f.keyId), eq(agentApiKeyRateWindows.lane, "general")),
      );
    if (windowRow === undefined) throw new Error("missing general window");
    expect(afterThrottle.quota.general.resetAt).toBe(
      Math.ceil((windowRow.windowStartedAt.getTime() + 60_000) / 1000),
    );

    await database.db.execute(
      sql`update agent_api_key_rate_windows
          set window_started_at = statement_timestamp() - interval '61 seconds'
          where key_id = ${f.keyId} and lane = 'general'`,
    );
    const rolled = await listKeyRequests(f.app, f.keyId);
    expect(rolled.quota.general).toMatchObject({
      limit: 3,
      remaining: 3,
      throttledLastHour: true,
    });
    expect(rolled.quota.general.resetAt).toBeGreaterThanOrEqual(nowSec);

    await database.db.execute(
      sql`update agent_api_key_rate_windows
          set last_throttled_at = statement_timestamp() - interval '2 hours'
          where key_id = ${f.keyId} and lane = 'general'`,
    );
    const cleared = await listKeyRequests(f.app, f.keyId);
    expect(cleared.quota.general.throttledLastHour).toBe(false);

    for (const expectedStatus of [409, 409, 429]) {
      const res = await postJson(
        f.app,
        `/api/issues/${issue.id}/work-sessions/renew`,
        {},
        { bearer: f.secret },
      );
      expect(res.status).toBe(expectedStatus);
    }
    const afterSafety = await listKeyRequests(f.app, f.keyId);
    expect(afterSafety.quota.sessionSafety).toMatchObject({
      limit: 2,
      remaining: 0,
      throttledLastHour: true,
    });
    expect(afterSafety.quota.general).toMatchObject({
      limit: 3,
      remaining: 3,
      throttledLastHour: false,
    });
  });

  it("enforces strict owner, workspace-owner, system-admin, and agent-bearer boundaries", async () => {
    const { app } = makeApp();

    const member = await insertHuman("request-log-member@example.com");
    const memberCookie = await createSession(member.id);
    const outsider = await insertHuman("request-log-outsider@example.com");
    const outsiderCookie = await createSession(outsider.id);

    const team = await sharedWorkspace("Request log team", adminHumanId);
    const teamProject = await projectFor(team.id, "Team project", adminHumanId);
    await membership(team.id, member.id, false);
    await grant(teamProject.id, member.id, "contribute");

    const memberKey = await issueKeyFor(app, memberCookie, team.id, teamProject.id);
    const ownKey = await fixture();

    // Owner route: owning human only; everyone else gets 404.
    expect(
      (
        await getJson(app, `/api/agents/keys/${memberKey.keyId}/requests`, {
          cookie: memberCookie,
        })
      ).status,
    ).toBe(200);
    await expectProblem(
      await getJson(app, `/api/agents/keys/${memberKey.keyId}/requests`, { cookie }),
      404,
      "key_not_found",
    );
    await expectProblem(
      await getJson(app, `/api/agents/keys/${memberKey.keyId}/requests`, {
        cookie: outsiderCookie,
      }),
      404,
      "key_not_found",
    );

    // Workspace route: workspace owner only; non-owners get 403 even if they own the key.
    expect(
      (
        await getJson(app, `/api/workspaces/${team.id}/agent-keys/${memberKey.keyId}/requests`, {
          cookie,
        })
      ).status,
    ).toBe(200);
    await expectProblem(
      await getJson(app, `/api/workspaces/${team.id}/agent-keys/${memberKey.keyId}/requests`, {
        cookie: memberCookie,
      }),
      403,
      "not_workspace_owner",
    );
    await expectProblem(
      await getJson(app, `/api/workspaces/${team.id}/agent-keys/${memberKey.keyId}/requests`, {
        cookie: outsiderCookie,
      }),
      403,
      "not_workspace_owner",
    );

    // Other-workspace key answers 404 under a workspace the caller owns.
    await expectProblem(
      await getJson(app, `/api/workspaces/${team.id}/agent-keys/${ownKey.keyId}/requests`, {
        cookie,
      }),
      404,
      "key_not_found",
    );

    // System administrator without workspace access has no implicit access.
    const otherTeam = await sharedWorkspace("Request log other team", outsider.id);
    const otherProject = await projectFor(otherTeam.id, "Other project", outsider.id);
    await grant(otherProject.id, outsider.id, "manage");
    const outsiderKey = await issueKeyFor(app, outsiderCookie, otherTeam.id, otherProject.id);

    const [admin] = await database.db.select().from(humans).where(eq(humans.id, adminHumanId));
    expect(admin?.isSystemAdministrator).toBe(true);
    await expectProblem(
      await getJson(
        app,
        `/api/workspaces/${otherTeam.id}/agent-keys/${outsiderKey.keyId}/requests`,
        { cookie },
      ),
      403,
      "not_workspace_owner",
    );
    await expectProblem(
      await getJson(app, `/api/agents/keys/${outsiderKey.keyId}/requests`, { cookie }),
      404,
      "key_not_found",
    );

    // Agent bearer keys cannot read request logs.
    await expectProblem(
      await getJson(app, `/api/agents/keys/${memberKey.keyId}/requests`, {
        bearer: memberKey.secret,
      }),
      401,
      "not_signed_in",
    );
    await expectProblem(
      await getJson(app, `/api/workspaces/${team.id}/agent-keys/${memberKey.keyId}/requests`, {
        bearer: memberKey.secret,
      }),
      401,
      "not_signed_in",
    );

    // Sanity: workspace owner sees requests recorded for the key.
    await getJson(app, "/api/agents/me", { bearer: memberKey.secret });
    const workspaceView = await listWorkspaceKeyRequests(
      app,
      team.id,
      memberKey.keyId,
      "filter=all",
      cookie,
    );
    expect(workspaceView.requests.length).toBeGreaterThan(0);

    // A removed member loses owner-route access to their key's request metadata.
    await database.db
      .delete(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, team.id),
          eq(workspaceMemberships.humanId, member.id),
        ),
      );
    await expectProblem(
      await getJson(app, `/api/agents/keys/${memberKey.keyId}/requests`, {
        cookie: memberCookie,
      }),
      404,
      "key_not_found",
    );
  });
});
