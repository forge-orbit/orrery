import { randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  AgentIdentity,
  AgentKeyRequestsResponse,
  CreateAgentKeyResponse,
  Issue,
  Problem,
  Project,
  WorkSession,
} from "@orrery/contract";
import { eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentApiKeyRateWindows,
  agentApiKeys,
  agentKeyEvents,
  dispatchTokens,
  humans,
  runnerDispatches,
  runnerHosts,
  runners,
  runs as runRows,
  workspaces,
} from "../../db/schema.ts";
import { createDb, type Database } from "../../platform/db.ts";
import type {
  ApiKeyRequestContext,
  ApiKeyRequestOutcome,
  ApiKeyInterceptor,
} from "../../platform/api-key.ts";
import { createApp } from "../../platform/http.ts";
import { createLogger, type Logger } from "../../platform/log.ts";
import { migrate } from "../../platform/migrate.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { createAccountsFeature } from "../accounts/index.ts";
import { createProjectsFeature, type WorkSessionGate } from "../projects/index.ts";
import { createSessionsFeature } from "../work-sessions/index.ts";
import {
  createAgentsFeature,
  newDispatchToken,
  type AgentAuthenticator,
  type ApiKeyRateLimits,
} from "../agents/index.ts";

const SECRET = "correct horse battery staple staple";
const ADMIN_EMAIL = "rate-limit-admin@example.com";
const ADMIN_PASSWORD = "rate-limit-admin-password";
const PUBLIC_URL = "http://localhost";
const silentLogger: Logger = createLogger("error");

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

const rateHeaders = (res: Response) => ({
  limit: res.headers.get("x-ratelimit-limit"),
  remaining: res.headers.get("x-ratelimit-remaining"),
  reset: res.headers.get("x-ratelimit-reset"),
  retryAfter: res.headers.get("retry-after"),
});

let pg: StartedPostgreSqlContainer;
let database: Database;
let cookie: string;
let humanId: string;
let workspaceId: string;
let projectId: string;

type OutcomeObserver = (
  context: ApiKeyRequestContext,
  outcome: ApiKeyRequestOutcome,
) => void | Promise<void>;

function makeApp(limits?: ApiKeyRateLimits, observe?: OutcomeObserver): Hono {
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

  let agentsForApp = agentsFeature;
  if (observe !== undefined) {
    const base = agentsFeature.apiKeyInterceptor;
    const interceptor: ApiKeyInterceptor = {
      resolve: (token) => base.resolve(token),
      classify: (request) => base.classify(request),
      consume: (keyId, lane, cost) => base.consume(keyId, lane, cost),
      onRequestComplete: (context, outcome) => observe(context, outcome),
    };
    agentsForApp = { ...agentsFeature, apiKeyInterceptor: interceptor };
  }

  return createApp({
    features: [accounts, projectsFeature, agentsForApp, sessionsFeature],
    publicUrl: PUBLIC_URL,
    log: silentLogger,
  });
}

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18").start();
  database = createDb(pg.getConnectionUri());
  const migrationsDir = new URL("../../../../../db/migrations", import.meta.url).pathname;
  await migrate(database.sql, migrationsDir);

  const app = makeApp();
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
  humanId = admin.id;
  const [workspace] = await database.db
    .select()
    .from(workspaces)
    .where(eq(workspaces.personalOwnerHumanId, humanId));
  if (workspace === undefined) throw new Error("personal workspace not created");
  workspaceId = workspace.id;

  const created = await app.request(`/api/workspaces/${workspaceId}/projects`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ name: "Rate limit project" }),
  });
  if (created.status !== 201) throw new Error(`project creation failed with ${created.status}`);
  projectId = Project.parse(await created.json()).id;
}, 120_000);

afterAll(async () => {
  await database?.sql.end();
  await pg?.stop();
});

afterEach(async () => {
  await database.db.transaction(async (tx) => {
    await tx.execute(sql`delete from dispatch_tokens`);
    await tx.execute(sql`delete from runner_commands`);
    await tx.execute(sql`delete from runner_dispatches`);
    await tx.execute(sql`delete from runners`);
    await tx.execute(sql`delete from runner_hosts`);
    await tx.execute(sql`delete from work_session_activities`);
    await tx.execute(sql`delete from work_sessions`);
    await tx.execute(sql`delete from agent_key_events`);
    await tx.execute(sql`delete from agent_api_key_rate_windows`);
    await tx.execute(sql`delete from agent_api_key_projects`);
    await tx.execute(sql`delete from agent_api_keys`);
    await tx.execute(sql`delete from project_activity`);
    await tx.execute(sql`delete from issue_dependencies`);
    await tx.execute(sql`delete from issue_labels`);
    await tx.execute(sql`delete from issue_comments`);
    await tx.execute(sql`delete from issues`);
    await tx.execute(sql`delete from run_children`);
    await tx.execute(sql`delete from run_model_changes`);
    await tx.execute(sql`delete from runs`);
    await tx.execute(sql`delete from agents`);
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

async function fixture(limits?: ApiKeyRateLimits, observe?: OutcomeObserver) {
  const app = makeApp(limits, observe);
  const agentName = `rate-agent-${randomUUID()}`;
  const agentRes = await postJson(app, "/api/agents", { name: agentName }, { cookie });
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
  return { app, agentId, keyId: issued.key.id, secret: issued.secret };
}

async function createIssue(app: Hono, title: string): Promise<Issue> {
  const res = await postJson(app, `/api/projects/${projectId}/issues`, { title }, { cookie });
  expect(res.status).toBe(201);
  return Issue.parse(await res.json());
}

async function createRun(agentId: string): Promise<string> {
  const id = randomUUID();
  await database.db.insert(runRows).values({
    id,
    agentId,
    workspaceId,
    status: "active",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return id;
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

async function mcpBatch(app: Hono, secret: string, messages: readonly unknown[]) {
  const response = await app.request("/mcp", {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify(messages),
  });
  const responseCopy = response.clone();
  const text = await response.text();
  const payloads: unknown[] = [];
  if (response.headers.get("content-type")?.startsWith("application/json")) {
    if (text.trim() !== "") {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) payloads.push(...parsed);
      else payloads.push(parsed);
    }
  } else {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data: ")) {
        const data = trimmed.slice(6).trim();
        if (data !== "") payloads.push(JSON.parse(data));
      } else if (trimmed.startsWith("{")) {
        payloads.push(JSON.parse(trimmed));
      }
    }
  }
  return { response: responseCopy, text, payloads };
}

async function windowRow(keyId: string, lane: "general" | "session_safety") {
  const [row] = await database.db
    .select()
    .from(agentApiKeyRateWindows)
    .where(
      sql`${agentApiKeyRateWindows.keyId} = ${keyId} and ${agentApiKeyRateWindows.lane} = ${lane}`,
    );
  return row;
}

async function keyRequests(app: Hono, keyId: string) {
  const res = await getJson(app, `/api/agents/keys/${keyId}/requests`, { cookie });
  expect(res.status).toBe(200);
  return AgentKeyRequestsResponse.parse(await res.json());
}

describe("per-API-key rate limits on Postgres", () => {
  it("returns accurate headers on normal and 429 responses, marks throttling, and rolls over windows", async () => {
    const f = await fixture({ generalPerMinute: 3, safetyPerMinute: 2 });

    for (const expectedRemaining of ["2", "1", "0"]) {
      const res = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
      expect(res.status).toBe(200);
      const headers = rateHeaders(res);
      expect(headers.limit).toBe("3");
      expect(headers.remaining).toBe(expectedRemaining);
      expect(headers.reset).toMatch(/^\d+$/);
      expect(headers.retryAfter).toBeNull();
    }

    const beforeRow = await windowRow(f.keyId, "general");
    if (beforeRow === undefined) throw new Error("missing general window");
    expect(beforeRow.requestCount).toBe(3);
    expect(beforeRow.lastThrottledAt).toBeNull();
    const resetAt = Math.ceil((beforeRow.windowStartedAt.getTime() + 60_000) / 1000);

    const throttled = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
    await expectProblem(throttled, 429, "api_key_rate_limited");
    const throttledHeaders = rateHeaders(throttled);
    expect(throttledHeaders.limit).toBe("3");
    expect(throttledHeaders.remaining).toBe("0");
    expect(throttledHeaders.reset).toBe(String(resetAt));
    const retryAfter = Number(throttledHeaders.retryAfter);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);

    const throttledRow = await windowRow(f.keyId, "general");
    if (throttledRow === undefined) throw new Error("missing throttled window");
    expect(throttledRow.requestCount).toBe(4);
    expect(throttledRow.lastThrottledAt).not.toBeNull();

    await database.db.execute(
      sql`update agent_api_key_rate_windows
          set window_started_at = statement_timestamp() - interval '61 seconds'
          where key_id = ${f.keyId} and lane = 'general'`,
    );
    const rolled = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
    expect(rolled.status).toBe(200);
    const rolledHeaders = rateHeaders(rolled);
    expect(rolledHeaders.limit).toBe("3");
    expect(rolledHeaders.remaining).toBe("2");
    const rolledRow = await windowRow(f.keyId, "general");
    if (rolledRow === undefined) throw new Error("missing rolled window");
    expect(rolledRow.requestCount).toBe(1);
    expect(rolledRow.windowStartedAt.getTime()).toBeGreaterThanOrEqual(
      beforeRow.windowStartedAt.getTime(),
    );
    expect(rolledHeaders.reset).toBe(
      String(Math.ceil((rolledRow.windowStartedAt.getTime() + 60_000) / 1000)),
    );
  });

  it("stamps last_throttled_at when a fresh key's first call is an over-limit general MCP batch", async () => {
    const f = await fixture({ generalPerMinute: 1, safetyPerMinute: 2 });
    expect(await windowRow(f.keyId, "general")).toBeUndefined();

    const batch = await mcpBatch(f.app, f.secret, [
      {
        jsonrpc: "2.0",
        id: "over-1",
        method: "tools/call",
        params: { name: "list_projects", arguments: {} },
      },
      {
        jsonrpc: "2.0",
        id: "over-2",
        method: "tools/call",
        params: { name: "list_projects", arguments: {} },
      },
    ]);
    await expectProblem(batch.response, 429, "api_key_rate_limited");

    const row = await windowRow(f.keyId, "general");
    if (row === undefined) throw new Error("missing fresh general window");
    expect(row.requestCount).toBe(2);
    expect(row.lastThrottledAt).not.toBeNull();

    const listed = await keyRequests(f.app, f.keyId);
    expect(listed.quota.general).toMatchObject({
      limit: 1,
      remaining: 0,
      throttledLastHour: true,
    });
    expect(listed.quota.sessionSafety.throttledLastHour).toBe(false);
  });

  it("stamps last_throttled_at when a fresh key's first call is an over-limit safety MCP batch", async () => {
    const f = await fixture({ generalPerMinute: 5, safetyPerMinute: 2 });
    const issueId = randomUUID();
    const batch = await mcpBatch(
      f.app,
      f.secret,
      ["safety-over-1", "safety-over-2", "safety-over-3"].map((id) => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "renew_claim", arguments: { issueId } },
      })),
    );
    await expectProblem(batch.response, 429, "api_key_rate_limited");

    const row = await windowRow(f.keyId, "session_safety");
    if (row === undefined) throw new Error("missing fresh safety window");
    expect(row.requestCount).toBe(3);
    expect(row.lastThrottledAt).not.toBeNull();

    const listed = await keyRequests(f.app, f.keyId);
    expect(listed.quota.sessionSafety).toMatchObject({
      limit: 2,
      remaining: 0,
      throttledLastHour: true,
    });
    expect(await windowRow(f.keyId, "general")).toBeUndefined();
  });

  it("stamps last_throttled_at when an expired window rolls over on an over-limit MCP batch", async () => {
    const f = await fixture({ generalPerMinute: 1, safetyPerMinute: 2 });
    const first = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
    expect(first.status).toBe(200);
    const before = await windowRow(f.keyId, "general");
    if (before === undefined) throw new Error("missing general window");
    expect(before.requestCount).toBe(1);
    expect(before.lastThrottledAt).toBeNull();

    await database.db.execute(
      sql`update agent_api_key_rate_windows
          set window_started_at = statement_timestamp() - interval '61 seconds',
              last_throttled_at = null
          where key_id = ${f.keyId} and lane = 'general'`,
    );

    const batch = await mcpBatch(f.app, f.secret, [
      {
        jsonrpc: "2.0",
        id: "rollover-1",
        method: "tools/call",
        params: { name: "list_projects", arguments: {} },
      },
      {
        jsonrpc: "2.0",
        id: "rollover-2",
        method: "tools/call",
        params: { name: "list_projects", arguments: {} },
      },
    ]);
    await expectProblem(batch.response, 429, "api_key_rate_limited");

    const rolled = await windowRow(f.keyId, "general");
    if (rolled === undefined) throw new Error("missing rolled general window");
    expect(rolled.windowStartedAt.getTime()).toBeGreaterThan(before.windowStartedAt.getTime());
    expect(rolled.requestCount).toBe(2);
    expect(rolled.lastThrottledAt).not.toBeNull();

    const listed = await keyRequests(f.app, f.keyId);
    expect(listed.quota.general).toMatchObject({
      limit: 1,
      remaining: 0,
      throttledLastHour: true,
    });
  });

  it("increments atomically under concurrency and admits exactly the cap", async () => {
    const f = await fixture({ generalPerMinute: 7, safetyPerMinute: 2 });
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => getJson(f.app, "/api/agents/me", { bearer: f.secret })),
    );
    const statuses = responses.map((res) => res.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(7);
    expect(statuses.filter((status) => status === 429)).toHaveLength(13);
    for (const res of responses.filter((response) => response.status === 200)) {
      const headers = rateHeaders(res);
      expect(headers).toMatchObject({ limit: "7", retryAfter: null });
      expect(headers.reset).toMatch(/^\d+$/);
      expect(Number(headers.remaining)).toBeGreaterThanOrEqual(0);
    }
    for (const res of responses.filter((response) => response.status === 429)) {
      const headers = rateHeaders(res);
      expect(headers).toMatchObject({ limit: "7", remaining: "0" });
      expect(headers.reset).toMatch(/^\d+$/);
      expect(Number(headers.retryAfter)).toBeGreaterThanOrEqual(1);
      await expectProblem(res, 429, "api_key_rate_limited");
    }
    const row = await windowRow(f.keyId, "general");
    // Rejections clamp the window at limit + 1 instead of growing without bound.
    expect(row?.requestCount).toBe(8);
    expect(row?.lastThrottledAt).not.toBeNull();
  });

  it("keeps session_safety REST renew/stop working after the general lane is exhausted", async () => {
    const f = await fixture({ generalPerMinute: 3, safetyPerMinute: 2 });
    const issue = await createIssue(f.app, "Lane isolation REST");
    const runId = await createRun(f.agentId);
    const claimed = await postJson(
      f.app,
      `/api/issues/${issue.id}/work-sessions`,
      { runId },
      { bearer: f.secret },
    );
    expect(claimed.status).toBe(201);
    expect(WorkSession.parse(await claimed.json()).status).toBe("active");

    for (let i = 0; i < 2; i += 1) {
      const ok = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
      expect(ok.status).toBe(200);
    }
    const generalBlocked = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
    await expectProblem(generalBlocked, 429, "api_key_rate_limited");
    expect(rateHeaders(generalBlocked).limit).toBe("3");

    const renewed = await postJson(
      f.app,
      `/api/issues/${issue.id}/work-sessions/renew`,
      {},
      { bearer: f.secret },
    );
    expect(renewed.status).toBe(200);
    expect(rateHeaders(renewed)).toMatchObject({
      limit: "2",
      remaining: "1",
      retryAfter: null,
    });

    const stopped = await postJson(
      f.app,
      `/api/issues/${issue.id}/work-sessions/stop`,
      { outcome: "released" },
      { bearer: f.secret },
    );
    expect(stopped.status).toBe(200);
    expect(rateHeaders(stopped)).toMatchObject({
      limit: "2",
      remaining: "0",
      retryAfter: null,
    });

    const safetyBlocked = await postJson(
      f.app,
      `/api/issues/${issue.id}/work-sessions/renew`,
      {},
      { bearer: f.secret },
    );
    await expectProblem(safetyBlocked, 429, "api_key_rate_limited");
    expect(rateHeaders(safetyBlocked)).toMatchObject({
      limit: "2",
      remaining: "0",
    });
    expect(Number(rateHeaders(safetyBlocked).retryAfter)).toBeGreaterThanOrEqual(1);

    expect((await windowRow(f.keyId, "general"))?.requestCount).toBe(4);
    expect((await windowRow(f.keyId, "session_safety"))?.requestCount).toBe(3);
  });

  it("keeps session_safety MCP renew_claim/stop_session working while /mcp general calls throttle", async () => {
    const f = await fixture({ generalPerMinute: 3, safetyPerMinute: 2 });
    const issue = await createIssue(f.app, "Lane isolation MCP");
    const runId = await createRun(f.agentId);
    const claimed = await postJson(
      f.app,
      `/api/issues/${issue.id}/work-sessions`,
      { runId },
      { bearer: f.secret },
    );
    expect(claimed.status).toBe(201);

    for (const expectedRemaining of ["1", "0"]) {
      const listed = await mcpTool(f.app, f.secret, "list_work_sessions", { issueId: issue.id });
      expect(listed.response.status).toBe(200);
      expect(rateHeaders(listed.response)).toMatchObject({
        limit: "3",
        remaining: expectedRemaining,
        retryAfter: null,
      });
      const result = field(listed.payload, "result");
      expect(field(result, "isError")).not.toBe(true);
    }

    const generalBlocked = await mcpTool(f.app, f.secret, "list_work_sessions", {
      issueId: issue.id,
    });
    await expectProblem(generalBlocked.response, 429, "api_key_rate_limited");
    expect(rateHeaders(generalBlocked.response)).toMatchObject({
      limit: "3",
      remaining: "0",
    });

    const renewed = await mcpTool(f.app, f.secret, "renew_claim", { issueId: issue.id });
    expect(renewed.response.status).toBe(200);
    expect(rateHeaders(renewed.response)).toMatchObject({
      limit: "2",
      remaining: "1",
      retryAfter: null,
    });
    expect(field(field(renewed.payload, "result"), "isError")).not.toBe(true);

    const stopped = await mcpTool(f.app, f.secret, "stop_session", {
      issueId: issue.id,
      outcome: "released",
    });
    expect(stopped.response.status).toBe(200);
    expect(rateHeaders(stopped.response)).toMatchObject({
      limit: "2",
      remaining: "0",
      retryAfter: null,
    });
    expect(field(field(stopped.payload, "result"), "isError")).not.toBe(true);

    const safetyBlocked = await mcpTool(f.app, f.secret, "renew_claim", { issueId: issue.id });
    await expectProblem(safetyBlocked.response, 429, "api_key_rate_limited");
    expect(rateHeaders(safetyBlocked.response)).toMatchObject({
      limit: "2",
      remaining: "0",
    });
    expect(Number(rateHeaders(safetyBlocked.response).retryAfter)).toBeGreaterThanOrEqual(1);

    expect((await windowRow(f.keyId, "general"))?.requestCount).toBe(4);
    expect((await windowRow(f.keyId, "session_safety"))?.requestCount).toBe(3);
  });

  it("charges mixed MCP batch lanes independently and throttles only the exhausted lane's items", async () => {
    const f = await fixture({ generalPerMinute: 3, safetyPerMinute: 5 });
    const issue = await createIssue(f.app, "Mixed batch lanes");
    const runId = await createRun(f.agentId);
    const claimed = await postJson(
      f.app,
      `/api/issues/${issue.id}/work-sessions`,
      { runId },
      { bearer: f.secret },
    );
    expect(claimed.status).toBe(201);
    expect((await getJson(f.app, "/api/agents/me", { bearer: f.secret })).status).toBe(200);
    expect((await getJson(f.app, "/api/agents/me", { bearer: f.secret })).status).toBe(200);

    const safetyId = "safety-renew";
    const generalId = "general-list";
    const batch = await mcpBatch(f.app, f.secret, [
      {
        jsonrpc: "2.0",
        id: safetyId,
        method: "tools/call",
        params: { name: "renew_claim", arguments: { issueId: issue.id } },
      },
      {
        jsonrpc: "2.0",
        id: generalId,
        method: "tools/call",
        params: { name: "list_work_sessions", arguments: { issueId: issue.id } },
      },
    ]);
    expect(batch.response.status).toBe(200);
    expect(batch.response.headers.get("content-type")).toMatch(
      /text\/event-stream|application\/json/,
    );

    const byId = new Map<string, unknown>();
    for (const payload of batch.payloads) {
      const id = field(payload, "id");
      if (typeof id === "string") byId.set(id, payload);
    }
    const renewed = byId.get(safetyId);
    expect(renewed).toBeDefined();
    expect(field(field(renewed, "result"), "isError")).not.toBe(true);
    expect(field(renewed, "error")).toBeUndefined();

    const throttled = byId.get(generalId);
    expect(throttled).toBeDefined();
    const error = field(throttled, "error");
    expect(field(error, "code")).toBe(-32029);
    expect(field(error, "message")).toBe("Rate limit exceeded");
    const data = field(error, "data");
    expect(field(data, "code")).toBe("api_key_rate_limited");
    expect(field(data, "lane")).toBe("general");
    expect(Number(field(data, "retryAfter"))).toBeGreaterThanOrEqual(1);

    expect((await windowRow(f.keyId, "general"))?.requestCount).toBe(4);
    expect((await windowRow(f.keyId, "session_safety"))?.requestCount).toBe(1);
  });

  it("charges every message in a safety-only MCP batch against the safety lane", async () => {
    const f = await fixture({ generalPerMinute: 10, safetyPerMinute: 5 });
    const issue = await createIssue(f.app, "Safety batch accounting");
    const ids = ["safety-1", "safety-2", "safety-3"];
    const batch = await mcpBatch(
      f.app,
      f.secret,
      ids.map((id) => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "renew_claim", arguments: { issueId: issue.id } },
      })),
    );
    expect(batch.response.status).toBe(200);
    expect(batch.payloads).toHaveLength(3);
    expect((await windowRow(f.keyId, "session_safety"))?.requestCount).toBe(3);
    expect(await windowRow(f.keyId, "general")).toBeUndefined();
  });

  it("does not crash on an empty JSON-RPC batch", async () => {
    const f = await fixture({ generalPerMinute: 2, safetyPerMinute: 2 });
    const batch = await mcpBatch(f.app, f.secret, []);
    expect(batch.response.status).toBe(202);
    expect(batch.payloads).toEqual([]);
  });

  it("deletes rate windows with their API key via FK cascade", async () => {
    const f = await fixture({ generalPerMinute: 5, safetyPerMinute: 5 });
    const res = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
    expect(res.status).toBe(200);
    expect(await database.db.select().from(agentApiKeyRateWindows)).toHaveLength(1);
    await database.db.delete(agentKeyEvents).where(eq(agentKeyEvents.keyId, f.keyId));
    await database.db.delete(agentApiKeys).where(eq(agentApiKeys.id, f.keyId));
    expect(await database.db.select().from(agentApiKeyRateWindows)).toHaveLength(0);
  });

  it("leaves runner dispatch_tokens on their existing runner-specific limits", async () => {
    const f = await fixture({ generalPerMinute: 1, safetyPerMinute: 1 });
    const issue = await createIssue(f.app, "Dispatch exemption");
    const runId = await createRun(f.agentId);
    const claimed = await postJson(
      f.app,
      `/api/issues/${issue.id}/work-sessions`,
      { runId },
      { bearer: f.secret },
    );
    expect(claimed.status).toBe(201);
    const sessionId = WorkSession.parse(await claimed.json()).id;

    const exhausted = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
    await expectProblem(exhausted, 429, "api_key_rate_limited");

    const hostId = randomUUID();
    await database.db.insert(runnerHosts).values({
      id: hostId,
      humanId,
      displayName: "rate-limit-host",
      platform: "linux-x64",
      credentialHash: tokenHash(`host-${randomUUID()}`),
    });
    const runnerId = randomUUID();
    await database.db.insert(runners).values({
      id: runnerId,
      hostId,
      workspaceId,
      projectId,
      agentId: f.agentId,
      displayName: "rate-limit-runner",
      repoFingerprint: tokenHash(`repo-${randomUUID()}`),
    });
    const dispatchId = randomUUID();
    const attemptId = randomUUID();
    await database.db.insert(runnerDispatches).values({
      id: dispatchId,
      runnerId,
      workspaceId,
      projectId,
      issueId: issue.id,
      requestedByHumanId: humanId,
      agentId: f.agentId,
      dispatchAttemptId: attemptId,
      state: "active",
      runId,
      workSessionId: sessionId,
      acceptedAt: new Date(),
    });
    const dispatchSecret = newDispatchToken();
    await database.db.insert(dispatchTokens).values({
      id: randomUUID(),
      tokenHash: tokenHash(dispatchSecret),
      runnerHostId: hostId,
      runnerId,
      dispatchId,
      dispatchAttemptId: attemptId,
      agentId: f.agentId,
      workspaceId,
      projectId,
      issueId: issue.id,
      runId,
      workSessionId: sessionId,
    });

    const windowsBefore = await database.db.select().from(agentApiKeyRateWindows);
    const dispatchIdentity = await getJson(f.app, "/api/agents/me", {
      bearer: dispatchSecret,
    });
    expect(dispatchIdentity.status).toBe(200);
    const dispatchHeaders = rateHeaders(dispatchIdentity);
    expect(dispatchHeaders).toEqual({
      limit: null,
      remaining: null,
      reset: null,
      retryAfter: null,
    });
    expect(AgentIdentity.parse(await dispatchIdentity.json()).dispatchScope).toBeDefined();

    const windowsAfter = await database.db.select().from(agentApiKeyRateWindows);
    expect(windowsAfter).toHaveLength(windowsBefore.length);

    const apiKeyStillBlocked = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
    await expectProblem(apiKeyStillBlocked, 429, "api_key_rate_limited");
  });

  it("exposes the interception seam with 429, REST Problem and MCP isError outcomes", async () => {
    const events: { context: ApiKeyRequestContext; outcome: ApiKeyRequestOutcome }[] = [];
    const f = await fixture({ generalPerMinute: 1, safetyPerMinute: 5 }, (context, outcome) => {
      events.push({ context, outcome });
    });
    const issue = await createIssue(f.app, "Seam telemetry");

    const mcpToolError = await mcpTool(f.app, f.secret, "renew_claim", { issueId: issue.id });
    expect(mcpToolError.response.status).toBe(200);
    const mcpEvent = events.at(-1);
    expect(mcpEvent?.context).toMatchObject({
      keyId: f.keyId,
      agentId: f.agentId,
      workspaceId,
      request: {
        transport: "mcp",
        operation: "renew_claim",
        kind: "write",
        lane: "session_safety",
      },
    });
    expect(mcpEvent?.outcome).toMatchObject({
      statusCode: 200,
      errorCode: "session_required",
      throttled: false,
    });
    expect(mcpEvent?.outcome.durationMs).toBeGreaterThanOrEqual(0);

    const restProblem = await postJson(
      f.app,
      `/api/issues/${issue.id}/work-sessions/renew`,
      {},
      { bearer: f.secret },
    );
    await expectProblem(restProblem, 409, "session_required");
    expect(events.at(-1)).toMatchObject({
      context: {
        request: {
          transport: "rest",
          operation: "POST /api/issues/{issueId}/work-sessions/renew",
          kind: "write",
          lane: "session_safety",
        },
      },
      outcome: {
        statusCode: 409,
        errorCode: "session_required",
        throttled: false,
      },
    });

    const allowed = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
    expect(allowed.status).toBe(200);
    expect(events.at(-1)).toMatchObject({
      context: {
        request: {
          transport: "rest",
          operation: "GET /api/agents/me",
          kind: "read",
          lane: "general",
        },
      },
      outcome: { statusCode: 200, errorCode: null, throttled: false },
    });

    const throttled = await getJson(f.app, "/api/agents/me", { bearer: f.secret });
    await expectProblem(throttled, 429, "api_key_rate_limited");
    expect(events.at(-1)).toMatchObject({
      context: {
        request: {
          transport: "rest",
          operation: "GET /api/agents/me",
          kind: "read",
          lane: "general",
        },
      },
      outcome: { statusCode: 429, errorCode: "api_key_rate_limited", throttled: true },
    });
  });
});
