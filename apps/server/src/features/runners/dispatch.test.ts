import { randomBytes, randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { HarnessCatalog } from "@orrery/contract";
import {
  Attachment,
  DeviceCodeResponse,
  Dispatch,
  DispatchAcceptance,
  DispatchCommandPayload,
  HostCredentialResponse,
  Issue,
  IssueReviewContext,
  KnowledgeEntry,
  Problem,
  Runner,
  WorkSession,
} from "@orrery/contract";
import { and, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import {
  agents,
  browserSessions,
  dispatchTokens,
  humans,
  issues,
  projectAccessGrants,
  projects,
  runnerCommands,
  runnerDispatches,
  runners,
  runs,
  workSessions,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import { loadConfig } from "../../platform/config.ts";
import { createDb, type Database } from "../../platform/db.ts";
import type { ToolRegistrar } from "../../platform/feature.ts";
import { rootCause } from "../../platform/errors.ts";
import { createApp } from "../../platform/http.ts";
import { createLogger } from "../../platform/log.ts";
import { migrate } from "../../platform/migrate.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { createFeatures } from "../index.ts";
import type { SessionsFeature } from "../work-sessions/index.ts";

const SECRET = "dispatch-test-bootstrap-secret-123456";
const ADMIN_EMAIL = "dispatch-admin@example.com";
const ADMIN_PASSWORD = "dispatch-admin-password";
const PUBLIC_URL = "http://orrery.test";
const fingerprint = tokenHash("/home/secret/repo");

let pg: StartedPostgreSqlContainer;
let database: Database;
let app: Hono;
let features: ReturnType<typeof createFeatures>;
let adminCookie: string;
let adminHumanId: string;
let workspaceId: string;
let projectId: string;
let defaultAgentId: string;

function one<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("expected a row");
  return row;
}

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

const request = (
  path: string,
  opts: { method?: string; body?: unknown; cookie?: string; token?: string } = {},
) =>
  app.request(path, {
    method: opts.method ?? "GET",
    headers: {
      ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });

async function multipart() {
  const bytes = await sharp({
    create: { width: 40, height: 30, channels: 3, background: { r: 30, g: 90, b: 200 } },
  })
    .png()
    .toBuffer();
  const form = new FormData();
  form.set("file", new File([new Uint8Array(bytes)], "dispatch.png", { type: "image/png" }));
  return form;
}

const bearerForm = (path: string, token: string, form: FormData) =>
  app.request(path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });

async function createKnowledge(project: string, title: string) {
  const res = await request(`/api/projects/${project}/knowledge`, {
    method: "POST",
    cookie: adminCookie,
    body: { title, body: "knowledge body" },
  });
  expect(res.status).toBe(201);
  return KnowledgeEntry.parse(await res.json());
}

async function expectProblem(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toBe("application/problem+json");
  expect(Problem.parse(await res.json())).toMatchObject({ status, code });
}

async function login(email: string, password: string): Promise<string> {
  const res = await request("/api/auth/login", { method: "POST", body: { email, password } });
  expect(res.status).toBe(200);
  const cookie = res.headers
    .getSetCookie()
    .find((candidate) => candidate.startsWith("orrery_session="))
    ?.split(";")[0];
  if (cookie === undefined) throw new Error("session cookie was not set");
  return cookie;
}

async function insertHuman(email: string) {
  return one(
    await database.db
      .insert(humans)
      .values({
        id: randomUUID(),
        email,
        passwordHash: "scrypt$anything",
        emailVerifiedAt: sql`statement_timestamp()`,
      })
      .returning(),
  );
}

async function browserCookie(humanId: string) {
  const token = randomBytes(32).toString("base64url");
  await database.db.insert(browserSessions).values({
    id: randomUUID(),
    humanId,
    tokenHash: tokenHash(token),
    expiresAt: sql`statement_timestamp() + interval '1 hour'`,
  });
  return `orrery_session=${token}`;
}

async function enrollHost(cookie: string, name = "dispatch-laptop") {
  const verifier = randomBytes(32).toString("hex");
  const created = await request("/api/runners/device-codes", {
    method: "POST",
    body: { hostDisplayName: name, platform: "linux-x64", verifierHash: tokenHash(verifier) },
  });
  expect(created.status).toBe(201);
  const device = DeviceCodeResponse.parse(await created.json());
  const approved = await request(`/api/runners/device-codes/${device.userCode}/approve`, {
    method: "POST",
    cookie,
  });
  expect(approved.status).toBe(200);
  const exchanged = await request("/api/runners/device-codes/token", {
    method: "POST",
    body: { deviceCode: device.deviceCode, verifier },
  });
  expect(exchanged.status).toBe(200);
  return HostCredentialResponse.parse(await exchanged.json());
}

async function registerRunner(
  credential: string,
  agent = defaultAgentId,
  repoFingerprint = fingerprint,
) {
  const res = await request("/api/runners/register", {
    method: "POST",
    body: { workspaceId, projectId, agentId: agent, repoFingerprint },
    token: credential,
  });
  expect(res.status).toBe(201);
  return Runner.parse(await res.json());
}

async function registerRunnerWithCatalog(credential: string, catalog: HarnessCatalog) {
  const res = await request("/api/runners/register", {
    method: "POST",
    body: {
      workspaceId,
      projectId,
      agentId: defaultAgentId,
      repoFingerprint: fingerprint,
      harnessCatalog: catalog,
    },
    token: credential,
  });
  expect(res.status).toBe(201);
  return Runner.parse(await res.json());
}

async function createIssue(title: string) {
  const res = await request(`/api/projects/${projectId}/issues`, {
    method: "POST",
    body: { title },
    cookie: adminCookie,
  });
  expect(res.status).toBe(201);
  return Issue.parse(await res.json());
}

async function acceptedHandoffDispatch(title: string) {
  const host = await enrollHost(adminCookie);
  const runner = await registerRunner(host.credential);
  const issue = await createIssue(`${title}-${randomUUID()}`);
  const created = await request(`/api/issues/${issue.id}/dispatches`, {
    method: "POST",
    body: { runnerId: runner.id },
    cookie: adminCookie,
  });
  expect(created.status).toBe(201);
  const dispatch = Dispatch.parse(await created.json());
  const accepted = await request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
    method: "POST",
    token: host.credential,
  });
  expect(accepted.status).toBe(200);
  return {
    issue,
    runner,
    dispatch,
    acceptance: DispatchAcceptance.parse(await accepted.json()),
  };
}

async function reviewContextOf(issueId: string) {
  const response = await request(`/api/issues/${issueId}/review-context`, {
    cookie: adminCookie,
  });
  expect(response.status).toBe(200);
  return IssueReviewContext.parse(await response.json());
}

function createDispatch(
  issueId: string,
  runnerId: string,
  cookie: string,
  overrideAgentId?: string,
) {
  return request(`/api/issues/${issueId}/dispatches`, {
    method: "POST",
    body: { runnerId, ...(overrideAgentId === undefined ? {} : { agentId: overrideAgentId }) },
    cookie,
  });
}

async function dispatchCommand(dispatchId: string) {
  const [command] = await database.db
    .select()
    .from(runnerCommands)
    .where(and(eq(runnerCommands.dispatchId, dispatchId), eq(runnerCommands.kind, "dispatch")));
  if (command === undefined) throw new Error("no dispatch command in the outbox");
  return command;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

function isSessionsFeature(feature: { name: string }): feature is SessionsFeature {
  return feature.name === "work-sessions" && "service" in feature;
}

async function acceptedFixture() {
  const host = await enrollHost(adminCookie);
  const runner = await registerRunner(host.credential);
  const issue = await createIssue(`accepted-${randomUUID()}`);
  const created = await createDispatch(issue.id, runner.id, adminCookie);
  expect(created.status).toBe(201);
  const dispatch = Dispatch.parse(await created.json());
  const accepted = await request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
    method: "POST",
    token: host.credential,
  });
  expect(accepted.status).toBe(200);
  return {
    host,
    runner,
    issue,
    dispatch,
    acceptance: DispatchAcceptance.parse(await accepted.json()),
  };
}

type ToolResult = CallToolResult;
async function mcpTools(token: string) {
  const handlers = new Map<string, (args: unknown) => Promise<ToolResult>>();
  const tools: ToolRegistrar = {
    registerTool(tool, handler) {
      handlers.set(tool.name, handler);
    },
  };
  const bearerRequest = new Request(`${PUBLIC_URL}/mcp`, {
    headers: { authorization: `Bearer ${token}` },
  });
  for (const feature of features) feature.registerTools?.(tools, bearerRequest);
  return handlers;
}

const toolCode = (result: ToolResult) => field(result.structuredContent, "code");

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18").start();
  const config = loadConfig({
    DATABASE_URL: pg.getConnectionUri(),
    PUBLIC_URL,
    BOOTSTRAP_SECRET: SECRET,
    LOG_LEVEL: "error",
  });
  database = createDb(config.DATABASE_URL);
  const migrationsDir = new URL("../../../../../db/migrations", import.meta.url).pathname;
  await migrate(database.sql, migrationsDir);
  features = createFeatures(database, config, createLogger("error"));
  app = createApp({ features, publicUrl: PUBLIC_URL, log: createLogger("error") });

  const setup = await request("/api/setup/admin", {
    method: "POST",
    body: { secret: SECRET, email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  if (setup.status !== 201) throw new Error(`bootstrap failed with ${setup.status}`);
  const [admin] = await database.db.select().from(humans).where(eq(humans.email, ADMIN_EMAIL));
  adminHumanId = admin!.id;
}, 120_000);

beforeEach(async () => {
  adminCookie = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
  await database.db.transaction(async (tx) => {
    const [workspace] = await tx
      .insert(workspaces)
      .values({ id: randomUUID(), kind: "shared", name: "Dispatch workspace" })
      .returning();
    workspaceId = workspace!.id;
    await tx.insert(workspaceMemberships).values({
      id: randomUUID(),
      workspaceId,
      humanId: adminHumanId,
      isOwner: true,
    });
  });
  const [project] = await database.db
    .insert(projects)
    .values({
      id: randomUUID(),
      workspaceId,
      name: "Dispatch repo",
      key: `D${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
      createdByHumanId: adminHumanId,
    })
    .returning();
  projectId = project!.id;
  const [agent] = await database.db
    .insert(agents)
    .values({ id: randomUUID(), humanId: adminHumanId, name: `dispatch-agent-${randomUUID()}` })
    .returning();
  defaultAgentId = agent!.id;
});

afterEach(async () => {
  await database.db.transaction(async (tx) => {
    for (const table of [
      "dispatch_tokens",
      "runner_dispatches",
      "notifications",
      "work_session_activities",
      "questions",
      "project_activity",
      "work_sessions",
      "runs",
      "runners",
      "runner_device_codes",
      "runner_device_code_attempts",
      "runner_hosts",
      "attachment_references",
      "attachments",
      "knowledge_entries",
      "issues",
      "project_access_grants",
      "agent_api_key_projects",
      "agent_key_events",
      "agent_api_keys",
      "projects",
      "workspace_memberships",
      "browser_sessions",
      "agents",
    ]) {
      await tx.execute(sql.raw(`delete from ${table}`));
    }
    if (workspaceId !== undefined) {
      await tx.execute(sql`delete from workspaces where id = ${workspaceId}`);
    }
    await tx.execute(sql`delete from humans where id <> ${adminHumanId}`);
  });
});

afterAll(async () => {
  await database?.sql.end();
  await pg?.stop();
});

describe("manual dispatch creation (#196)", () => {
  it("is owner-only across a shared workspace and non-enumerating for outsiders", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue("owner-only issue");

    const teammate = await insertHuman(`teammate-${randomUUID()}@example.com`);
    await database.db.insert(workspaceMemberships).values({
      id: randomUUID(),
      workspaceId,
      humanId: teammate.id,
      isOwner: false,
    });
    await database.db.insert(projectAccessGrants).values({
      id: randomUUID(),
      projectId,
      humanId: teammate.id,
      level: "contribute",
      grantedByHumanId: adminHumanId,
    });
    const teammateCookie = await browserCookie(teammate.id);
    await expectProblem(
      await createDispatch(issue.id, runner.id, teammateCookie),
      403,
      "runner_forbidden",
    );

    const outsider = await insertHuman(`outsider-${randomUUID()}@example.com`);
    const outsiderCookie = await browserCookie(outsider.id);
    await expectProblem(
      await createDispatch(issue.id, runner.id, outsiderCookie),
      404,
      "issue_not_found",
    );

    const owned = await createDispatch(issue.id, runner.id, adminCookie);
    expect(owned.status).toBe(201);
    expect(Dispatch.parse(await owned.json())).toMatchObject({
      runnerId: runner.id,
      issueId: issue.id,
      agentId: defaultAgentId,
      state: "pending",
      runId: null,
      workSessionId: null,
    });
  });

  it("validates owner-human assignee compatibility without changing issues.assignee", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue("assignee compatibility");
    const [otherAgent] = await database.db
      .insert(agents)
      .values({ id: randomUUID(), humanId: adminHumanId, name: `other-${randomUUID()}` })
      .returning();
    const otherHumanId = randomUUID();
    await database.db
      .insert(humans)
      .values({ id: otherHumanId, email: `${otherHumanId}@example.com`, passwordHash: "scrypt$x" });
    await database.db
      .update(issues)
      .set({ assigneeHumanId: otherHumanId })
      .where(eq(issues.id, issue.id));
    expect(issue.id.length).toBeGreaterThan(0);
    await expectProblem(
      await createDispatch(issue.id, runner.id, adminCookie),
      409,
      "issue_not_claimable",
    );

    // The host human's own assignment is dispatchable, and any Agent owned by
    // that human is a valid override.
    await database.db
      .update(issues)
      .set({ assigneeHumanId: adminHumanId })
      .where(eq(issues.id, issue.id));
    const compatible = await createDispatch(issue.id, runner.id, adminCookie, otherAgent!.id);
    expect(compatible.status).toBe(201);
    const [after] = await database.db
      .select({ assigneeHumanId: issues.assigneeHumanId })
      .from(issues)
      .where(eq(issues.id, issue.id));
    expect(after).toMatchObject({ assigneeHumanId: adminHumanId });

    const unassignedIssue = await createIssue("unassigned compatibility");
    const reset = await request(`/api/issues/${unassignedIssue.id}`, {
      method: "PATCH",
      body: { assigneeHumanId: null },
      cookie: adminCookie,
    });
    expect(reset.status).toBe(200);
    expect((await createDispatch(unassignedIssue.id, runner.id, adminCookie)).status).toBe(201);
  });
});

describe("custom dispatch prompt (#239)", () => {
  it("persists the prompt and carries it in the outbox dispatch command", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue("prompted dispatch");
    const created = await request(`/api/issues/${issue.id}/dispatches`, {
      method: "POST",
      body: { runnerId: runner.id, prompt: "  Use the additive migration strategy.  " },
      cookie: adminCookie,
    });
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());
    expect(dispatch.prompt).toBe("Use the additive migration strategy.");

    const command = await dispatchCommand(dispatch.id);
    expect(field(command.payload, "prompt")).toBe("Use the additive migration strategy.");

    // The one-shot `orrery-runner work` path shares the same persistence.
    const oneShotIssue = await createIssue("one-shot prompted dispatch");
    const oneShot = await request(`/api/runners/${runner.id}/dispatches`, {
      method: "POST",
      body: { issueId: oneShotIssue.id, prompt: "Work only inside the worktree." },
      token: host.credential,
    });
    expect(oneShot.status).toBe(201);
    const oneShotDispatch = Dispatch.parse(await oneShot.json());
    expect(oneShotDispatch.prompt).toBe("Work only inside the worktree.");
    expect(field((await dispatchCommand(oneShotDispatch.id)).payload, "prompt")).toBe(
      "Work only inside the worktree.",
    );
  });

  it("bounds prompts in Unicode code points, matching Postgres char_length", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue("emoji prompt boundary");
    const emoji = "🙂"; // one code point, two UTF-16 units
    const atLimit = emoji.repeat(16_000);

    const accepted = await request(`/api/issues/${issue.id}/dispatches`, {
      method: "POST",
      body: { runnerId: runner.id, prompt: `  ${atLimit}  ` },
      cookie: adminCookie,
    });
    expect(accepted.status).toBe(201);
    expect(Dispatch.parse(await accepted.json()).prompt).toBe(atLimit);

    const over = await request(`/api/issues/${issue.id}/dispatches`, {
      method: "POST",
      body: { runnerId: runner.id, prompt: emoji.repeat(16_001) },
      cookie: adminCookie,
    });
    await expectProblem(over, 400, "validation_failed");
  });

  it("hides a trashed issue's prompt from the single-Dispatch endpoint", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue("trashed prompt issue");
    const created = await request(`/api/issues/${issue.id}/dispatches`, {
      method: "POST",
      body: { runnerId: runner.id, prompt: "secret prompt" },
      cookie: adminCookie,
    });
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());

    const readable = await request(`/api/runners/dispatches/${dispatch.id}`, {
      cookie: adminCookie,
    });
    expect(readable.status).toBe(200);
    expect(Dispatch.parse(await readable.json()).prompt).toBe("secret prompt");

    await database.db
      .update(issues)
      .set({ deletedAt: sql`statement_timestamp()`, deletedByHumanId: adminHumanId })
      .where(eq(issues.id, issue.id));

    await expectProblem(
      await request(`/api/runners/dispatches/${dispatch.id}`, { cookie: adminCookie }),
      404,
      "dispatch_not_found",
    );
    const list = await request(`/api/issues/${issue.id}/dispatches`, { cookie: adminCookie });
    expect(list.status).toBe(404);
  });

  it("treats a whitespace-only prompt as omitted and rejects an over-limit prompt", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue("blank prompt dispatch");
    const created = await request(`/api/issues/${issue.id}/dispatches`, {
      method: "POST",
      body: { runnerId: runner.id, prompt: "   \n\t " },
      cookie: adminCookie,
    });
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());
    expect(dispatch.prompt).toBeNull();
    const command = await dispatchCommand(dispatch.id);
    expect(field(command.payload, "prompt")).toBeUndefined();

    await expectProblem(
      await request(`/api/issues/${issue.id}/dispatches`, {
        method: "POST",
        body: { runnerId: runner.id, prompt: "x".repeat(16001) },
        cookie: adminCookie,
      }),
      400,
      "validation_failed",
    );
    expect(
      (
        await database.db
          .select({ prompt: runnerDispatches.prompt })
          .from(runnerDispatches)
          .where(eq(runnerDispatches.issueId, issue.id))
      ).every((row) => row.prompt === null),
    ).toBe(true);
  });

  it("serves the prompt to project readers through the single-dispatch endpoint", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue("reader prompt dispatch");
    const created = await request(`/api/issues/${issue.id}/dispatches`, {
      method: "POST",
      body: { runnerId: runner.id, prompt: "Focus on the migration first." },
      cookie: adminCookie,
    });
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());

    const reader = await insertHuman(`reader-${randomUUID()}@example.com`);
    await database.db.insert(workspaceMemberships).values({
      id: randomUUID(),
      workspaceId,
      humanId: reader.id,
      isOwner: false,
    });
    await database.db.insert(projectAccessGrants).values({
      id: randomUUID(),
      projectId,
      humanId: reader.id,
      level: "read",
      grantedByHumanId: adminHumanId,
    });
    const readerRead = await request(`/api/runners/dispatches/${dispatch.id}`, {
      cookie: await browserCookie(reader.id),
    });
    expect(readerRead.status).toBe(200);
    expect(Dispatch.parse(await readerRead.json()).prompt).toBe("Focus on the migration first.");

    const member = await insertHuman(`no-grant-${randomUUID()}@example.com`);
    await database.db.insert(workspaceMemberships).values({
      id: randomUUID(),
      workspaceId,
      humanId: member.id,
      isOwner: false,
    });
    await expectProblem(
      await request(`/api/runners/dispatches/${dispatch.id}`, {
        cookie: await browserCookie(member.id),
      }),
      404,
      "dispatch_not_found",
    );
  });
});

const catalogWith = (catalogDefault: string): HarnessCatalog => {
  const at = new Date().toISOString();
  return {
    harnesses: [
      {
        id: "opencode",
        displayName: "OpenCode",
        source: "preset",
        defaultModel: catalogDefault,
        models: [
          {
            id: catalogDefault,
            label: "Catalog Model",
            reasoningDiscovery: "known",
            supportedEfforts: ["low", "medium", "high"],
            defaultEffort: "medium",
            probedAt: at,
          },
        ],
        probedAt: at,
      },
    ],
    probedAt: at,
  };
};

describe("per-dispatch harness, model and effort (#241)", () => {
  it("persists harness, model and effort on the dispatch and its outbox command", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunnerWithCatalog(host.credential, catalogWith("gpt-5"));
    const issue = await createIssue("options dispatch");
    const created = await request(`/api/issues/${issue.id}/dispatches`, {
      method: "POST",
      body: { runnerId: runner.id, harness: "opencode", model: "gpt-5", effort: "high" },
      cookie: adminCookie,
    });
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());
    expect(dispatch).toMatchObject({
      harness: "opencode",
      model: "gpt-5",
      effort: "high",
    });

    const command = await dispatchCommand(dispatch.id);
    expect(command.payload).toMatchObject({
      harness: "opencode",
      model: "gpt-5",
      effort: "high",
    });
    const [row] = await database.db
      .select()
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, dispatch.id));
    expect(row).toMatchObject({ harness: "opencode", model: "gpt-5", effort: "high" });

    // Project readers see the same choices through the single-dispatch endpoint.
    const read = await request(`/api/runners/dispatches/${dispatch.id}`, { cookie: adminCookie });
    expect(read.status).toBe(200);
    expect(Dispatch.parse(await read.json())).toMatchObject({
      harness: "opencode",
      model: "gpt-5",
      effort: "high",
    });
  });

  it("rejects an unpublished harness as Problem Details when the catalog is non-empty", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunnerWithCatalog(host.credential, catalogWith("gpt-5"));
    const issue = await createIssue("unknown harness dispatch");
    await expectProblem(
      await request(`/api/issues/${issue.id}/dispatches`, {
        method: "POST",
        body: { runnerId: runner.id, harness: "server-says-run-this" },
        cookie: adminCookie,
      }),
      409,
      "harness_unavailable",
    );
    const rows = await database.db
      .select({ id: runnerDispatches.id })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.issueId, issue.id));
    expect(rows).toEqual([]);
  });

  it("accepts any harness id before the Runner publishes a catalog", async () => {
    const host = await enrollHost(adminCookie, "no-catalog-laptop");
    const runner = await registerRunner(host.credential);
    const issue = await createIssue("catalogless dispatch");
    const created = await request(`/api/issues/${issue.id}/dispatches`, {
      method: "POST",
      body: { runnerId: runner.id, harness: "a-local-user-harness" },
      cookie: adminCookie,
    });
    expect(created.status).toBe(201);
    expect(Dispatch.parse(await created.json()).harness).toBe("a-local-user-harness");
  });

  it("records the chosen harness and model on the accepted Run", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunnerWithCatalog(host.credential, catalogWith("gpt-5"));
    const issue = await createIssue("run options dispatch");
    const created = await request(`/api/issues/${issue.id}/dispatches`, {
      method: "POST",
      body: { runnerId: runner.id, harness: "opencode", model: "gpt-5", effort: "low" },
      cookie: adminCookie,
    });
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());
    const accepted = await request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
      method: "POST",
      token: host.credential,
    });
    expect(accepted.status).toBe(200);
    const acceptance = DispatchAcceptance.parse(await accepted.json());
    expect(acceptance.run).toMatchObject({ harness: "opencode", model: "gpt-5" });

    const [runRow] = await database.db
      .select({ harness: runs.harness, model: runs.model })
      .from(runs)
      .where(eq(runs.id, acceptance.run.id));
    expect(runRow).toEqual({ harness: "opencode", model: "gpt-5" });
  });
});

describe("atomic acceptance and fenced token", () => {
  it("registers the Run, claims the session and hashes the token in one transaction", async () => {
    const { dispatch, acceptance } = await acceptedFixture();
    expect(acceptance.dispatchToken).toMatch(/^orr_dt_[0-9a-f]{64}$/);
    expect(acceptance.dispatch).toMatchObject({ state: "active" });
    expect(acceptance.run.nativeSessionId).toBe(dispatch.dispatchAttemptId);
    expect(acceptance.session).toMatchObject({
      issueId: dispatch.issueId,
      runId: acceptance.run.id,
      status: "active",
    });

    const [tokenRow] = await database.db
      .select()
      .from(dispatchTokens)
      .where(eq(dispatchTokens.dispatchId, dispatch.id));
    expect(tokenRow?.tokenHash).toBe(tokenHash(acceptance.dispatchToken));
    expect(JSON.stringify(tokenRow)).not.toContain(acceptance.dispatchToken);
    expect(tokenRow).toMatchObject({
      runnerHostId: acceptance.dispatch.hostId,
      runnerId: dispatch.runnerId,
      dispatchAttemptId: dispatch.dispatchAttemptId,
      agentId: dispatch.agentId,
      workspaceId,
      projectId,
      issueId: dispatch.issueId,
      runId: acceptance.run.id,
      workSessionId: acceptance.session.id,
      revokedAt: null,
    });
    const [storedRun] = await database.db.select().from(runs).where(eq(runs.id, acceptance.run.id));
    expect(storedRun?.nativeSessionId).toBe(dispatch.dispatchAttemptId);
    const [storedSession] = await database.db
      .select()
      .from(workSessions)
      .where(eq(workSessions.id, acceptance.session.id));
    expect(storedSession?.status).toBe("active");
  });

  it("resolves the token scope through agent authentication", async () => {
    const { acceptance } = await acceptedFixture();
    const identity = await request("/api/agents/me", { token: acceptance.dispatchToken });
    expect(identity.status).toBe(200);
    const body = await identity.json();
    expect(field(body, "dispatchScope")).toMatchObject({
      runnerHostId: acceptance.dispatch.hostId,
      runnerId: acceptance.dispatch.runnerId,
      dispatchId: acceptance.dispatch.id,
      dispatchAttemptId: acceptance.dispatch.dispatchAttemptId,
      agentId: acceptance.dispatch.agentId,
      workspaceId,
      projectId,
      issueId: acceptance.dispatch.issueId,
      runId: acceptance.run.id,
      workSessionId: acceptance.session.id,
    });
  });

  it("allows only the dispatched issue over REST and MCP, including fenced lease renewal", async () => {
    const { issue, acceptance, dispatch } = await acceptedFixture();
    const other = await createIssue("other dispatched issue");
    const token = acceptance.dispatchToken;

    expect((await request(`/api/issues/${issue.id}`, { token })).status).toBe(200);
    expect(
      (
        await request(`/api/issues/${issue.id}`, {
          method: "PATCH",
          body: { title: "dispatched edit" },
          token,
        })
      ).status,
    ).toBe(200);
    await expectProblem(
      await request(`/api/issues/${other.id}`, { token }),
      403,
      "dispatch_forbidden",
    );
    await expectProblem(
      await request(`/api/projects/${projectId}/issues`, {
        method: "POST",
        body: { title: "forbidden creation" },
        token,
      }),
      403,
      "dispatch_forbidden",
    );
    // The Runner's lease watchdog renews the bound session over REST.
    const renewed = await request(`/api/issues/${issue.id}/work-sessions/renew`, {
      method: "POST",
      body: { sessionId: acceptance.session.id },
      token,
    });
    expect(renewed.status).toBe(200);
    expect(field(await renewed.json(), "status")).toBe("active");
    await expectProblem(
      await request(`/api/issues/${other.id}/work-sessions/renew`, {
        method: "POST",
        body: {},
        token,
      }),
      403,
      "dispatch_forbidden",
    );

    const tools = await mcpTools(token);
    const get = tools.get("get_issue");
    if (get === undefined) throw new Error("get_issue tool missing");
    expect((await get({ issueId: issue.id })).isError).not.toBe(true);
    for (const [name, args] of [
      ["get_issue", { issueId: other.id }],
      ["create_issue", { projectId, title: "nope" }],
      ["claim_issue", { issueId: issue.id, runId: "other-run" }],
      ["renew_claim", { issueId: issue.id }],
      ["reacquire_issue", { issueId: issue.id, runId: acceptance.run.id }],
      ["orrery_run_checkin", { runKey: { harness: "opencode", nativeSessionId: "x" } }],
      ["report_progress", { issueId: issue.id, summary: "x", sessionId: "other-session" }],
      [
        "ask_for_input",
        { issueId: issue.id, runId: "other-run", question: "q", proposedFallback: "f" },
      ],
    ] as const) {
      const handler = tools.get(name);
      if (handler === undefined) throw new Error(`${name} tool missing`);
      const result = await handler(args);
      expect(result.isError, `${name} should refuse`).toBe(true);
      expect(toolCode(result), `${name} refusal code`).toBe("dispatch_forbidden");
    }
    const comments = tools.get("list_comments");
    if (comments === undefined) throw new Error("list_comments tool missing");
    expect((await comments({ issueId: issue.id })).isError).not.toBe(true);
    const log = tools.get("log_session_activity");
    if (log === undefined) throw new Error("log_session_activity tool missing");
    expect(
      (
        await log({
          issueId: issue.id,
          kind: "thought",
          summary: "working",
          sessionId: acceptance.session.id,
        })
      ).isError,
    ).not.toBe(true);
    const [row] = await database.db
      .select()
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, dispatch.id));
    expect(row?.state).toBe("active");
  });

  it("allows a fenced stop_session('released') but refuses another issue or session", async () => {
    const { issue, acceptance } = await acceptedFixture();
    const other = await createIssue("other released issue");
    const token = acceptance.dispatchToken;
    const tools = await mcpTools(token);
    const stop = tools.get("stop_session");
    if (stop === undefined) throw new Error("stop_session tool missing");

    for (const args of [
      { issueId: other.id, outcome: "released", sessionId: acceptance.session.id },
      { issueId: issue.id, outcome: "released", sessionId: "other-session" },
      { issueId: issue.id, outcome: "done", sessionId: acceptance.session.id },
    ]) {
      const result = await stop(args);
      expect(result.isError, `stop_session should refuse ${JSON.stringify(args)}`).toBe(true);
      expect(toolCode(result)).toBe("dispatch_forbidden");
    }

    const released = await stop({
      issueId: issue.id,
      outcome: "released",
      sessionId: acceptance.session.id,
    });
    expect(released.isError).not.toBe(true);
    const [stored] = await database.db
      .select()
      .from(workSessions)
      .where(eq(workSessions.id, acceptance.session.id));
    expect(stored?.status).toBe("released");
  });

  it("invalidates immediately when the work session ends", async () => {
    const { issue, acceptance } = await acceptedFixture();
    const stopped = await request(`/api/issues/${issue.id}/work-sessions/stop`, {
      method: "POST",
      body: { outcome: "review", sessionId: acceptance.session.id },
      token: acceptance.dispatchToken,
    });
    expect(stopped.status).toBe(200);
    await expectProblem(
      await request(`/api/issues/${issue.id}`, { token: acceptance.dispatchToken }),
      401,
      "dispatch_token_invalid",
    );
  });

  it("invalidates when the lease lapses in database time", async () => {
    const { issue, acceptance } = await acceptedFixture();
    expect(acceptance.dispatchToken).toMatch(/^orr_dt_/);
    await database.db
      .update(workSessions)
      .set({ leaseExpiresAt: sql`statement_timestamp() - interval '1 second'` })
      .where(eq(workSessions.id, acceptance.session.id));
    await expectProblem(
      await request(`/api/issues/${issue.id}`, { token: acceptance.dispatchToken }),
      401,
      "dispatch_token_invalid",
    );
  });

  it("invalidates on host revocation, runner revocation and human deactivation", async () => {
    const { host, runner, issue, acceptance } = await acceptedFixture();
    const token = acceptance.dispatchToken;
    const revoked = await request(`/api/runner-hosts/${acceptance.dispatch.hostId}/revoke`, {
      method: "POST",
      cookie: adminCookie,
    });
    expect(revoked.status).toBe(200);
    await expectProblem(
      await request(`/api/issues/${issue.id}`, { token }),
      401,
      "dispatch_token_invalid",
    );
    const [tokenRow] = await database.db
      .select()
      .from(dispatchTokens)
      .where(eq(dispatchTokens.dispatchId, acceptance.dispatch.id));
    expect(tokenRow?.revokedAt).not.toBeNull();

    await database.db
      .update(runners)
      .set({ revokedAt: sql`statement_timestamp()` })
      .where(eq(runners.id, runner.id));
    await expectProblem(
      await request(`/api/issues/${issue.id}`, { token }),
      401,
      "dispatch_token_invalid",
    );
    await database.db
      .update(humans)
      .set({ deactivatedAt: sql`statement_timestamp()` })
      .where(eq(humans.id, adminHumanId));
    await expectProblem(
      await request(`/api/issues/${issue.id}`, { token }),
      401,
      "dispatch_token_invalid",
    );
    await database.db
      .update(humans)
      .set({ deactivatedAt: null })
      .where(eq(humans.id, adminHumanId));
    expect(host.hostId).toBe(acceptance.dispatch.hostId);
  });

  it("invalidates when workspace access or runner access is withdrawn", async () => {
    const { issue, acceptance } = await acceptedFixture();
    expect(acceptance.dispatch.state).toBe("active");
    const newOwner = await insertHuman(`new-owner-${randomUUID()}@example.com`);
    await database.db.insert(workspaceMemberships).values({
      id: randomUUID(),
      workspaceId,
      humanId: newOwner.id,
      isOwner: true,
    });
    await database.db
      .update(workspaceMemberships)
      .set({ suspendedAt: sql`statement_timestamp()` })
      .where(
        and(
          eq(workspaceMemberships.workspaceId, workspaceId),
          eq(workspaceMemberships.humanId, adminHumanId),
        ),
      );
    await expectProblem(
      await request(`/api/issues/${issue.id}`, { token: acceptance.dispatchToken }),
      401,
      "dispatch_token_invalid",
    );
  });
});

describe("#196 review regressions", () => {
  it("resolves a Dispatch token identity inside agentProjectAccessInTransaction for attachments", async () => {
    const { issue, acceptance } = await acceptedFixture();
    const token = acceptance.dispatchToken;

    const uploaded = await bearerForm(
      `/api/projects/${projectId}/attachments`,
      token,
      await multipart(),
    );
    expect(uploaded.status).toBe(201);
    const attachment = Attachment.parse(await uploaded.json());
    const downloaded = await request(`/api/projects/${projectId}/attachments/${attachment.id}`, {
      token,
    });
    expect(downloaded.status).toBe(200);

    const [other] = await database.db
      .insert(projects)
      .values({
        id: randomUUID(),
        workspaceId,
        name: "Another project",
        key: `X${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
        createdByHumanId: adminHumanId,
      })
      .returning();
    await expectProblem(
      await bearerForm(`/api/projects/${other!.id}/attachments`, token, await multipart()),
      403,
      "dispatch_forbidden",
    );
    await expectProblem(
      await request(`/api/projects/${other!.id}/attachments/${attachment.id}`, { token }),
      403,
      "dispatch_forbidden",
    );
    expect(issue.id.length).toBeGreaterThan(0);
  });

  it("fences REST questions and work-session activities to the dispatched run and session", async () => {
    const { issue, acceptance } = await acceptedFixture();
    const token = acceptance.dispatchToken;
    const ask = (body: Record<string, unknown>) =>
      request("/api/questions", { method: "POST", token, body });
    const allowed = await ask({
      issueId: issue.id,
      runId: acceptance.run.id,
      question: "Need a decision",
      proposedFallback: "Continue with the plan",
    });
    expect(allowed.status).toBe(201);
    await expectProblem(
      await ask({
        issueId: issue.id,
        runId: "another-run",
        question: "Need a decision",
        proposedFallback: "Continue",
      }),
      403,
      "dispatch_forbidden",
    );

    const activityPath = `/api/issues/${issue.id}/work-sessions/activities`;
    const log = (body: Record<string, unknown>) =>
      request(activityPath, { method: "POST", token, body });
    expect(
      (
        await log({
          kind: "thought",
          summary: "working",
          sessionId: acceptance.session.id,
        })
      ).status,
    ).toBe(201);
    await expectProblem(
      await log({ kind: "thought", summary: "working", sessionId: "other-session" }),
      403,
      "dispatch_forbidden",
    );
  });

  it("fences knowledge reads and edits by the entry's project", async () => {
    const { acceptance } = await acceptedFixture();
    const token = acceptance.dispatchToken;
    const entry = await createKnowledge(projectId, "Dispatch knowledge");
    expect((await request(`/api/knowledge/${entry.id}`, { token })).status).toBe(200);
    expect(
      (
        await request(`/api/knowledge/${entry.id}`, {
          method: "PATCH",
          token,
          body: { title: "Edited by dispatch" },
        })
      ).status,
    ).toBe(200);

    const [other] = await database.db
      .insert(projects)
      .values({
        id: randomUUID(),
        workspaceId,
        name: "Foreign project",
        key: `Y${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
        createdByHumanId: adminHumanId,
      })
      .returning();
    const foreign = await createKnowledge(other!.id, "Foreign knowledge");
    await expectProblem(
      await request(`/api/knowledge/${foreign.id}`, { token }),
      403,
      "dispatch_forbidden",
    );
    await expectProblem(
      await request(`/api/knowledge/${foreign.id}`, {
        method: "PATCH",
        token,
        body: { title: "nope" },
      }),
      403,
      "dispatch_forbidden",
    );
    expect(acceptance.dispatch.state).toBe("active");
  });

  it("returns 404 for a workspace member with no project read access when listing dispatches", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue("no read access");
    expect((await createDispatch(issue.id, runner.id, adminCookie)).status).toBe(201);

    const member = await insertHuman(`no-grant-${randomUUID()}@example.com`);
    await database.db.insert(workspaceMemberships).values({
      id: randomUUID(),
      workspaceId,
      humanId: member.id,
      isOwner: false,
    });
    await expectProblem(
      await request(`/api/issues/${issue.id}/dispatches`, {
        cookie: await browserCookie(member.id),
      }),
      404,
      "issue_not_found",
    );
  });

  it("expires a lapsed claim at dispatch creation and translates a failed claim on accept", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue("lapsed claim issue");
    const [run] = await database.db
      .insert(runs)
      .values({ id: randomUUID(), agentId: defaultAgentId, workspaceId })
      .returning();
    await database.db.insert(workSessions).values({
      id: randomUUID(),
      agentId: defaultAgentId,
      runId: run!.id,
      workspaceId,
      issueId: issue.id,
      status: "active",
      leaseExpiresAt: sql`statement_timestamp() - interval '1 second'`,
    });
    await database.db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issue.id));

    const created = await createDispatch(issue.id, runner.id, adminCookie);
    expect(created.status).toBe(201);
    const [afterExpiry] = await database.db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issue.id));
    expect(afterExpiry?.status).toBe("todo");

    // Make the issue unclaimable after creation: accept must be a clean 409,
    // never an unhandled 500 from the claim service, and must settle the
    // pending dispatch to `ended` (never leaving it stranded in `pending`).
    await database.db.update(issues).set({ status: "backlog" }).where(eq(issues.id, issue.id));
    const dispatch = Dispatch.parse(await created.json());
    const accepted = await request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
      method: "POST",
      token: host.credential,
    });
    await expectProblem(accepted, 409, "issue_not_dispatchable");

    const [settled] = await database.db
      .select({ state: runnerDispatches.state })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, dispatch.id));
    expect(settled?.state).toBe("ended");

    // Once the issue returns to `todo`, a fresh dispatch succeeds.
    await database.db.update(issues).set({ status: "todo" }).where(eq(issues.id, issue.id));
    const retried = await createDispatch(issue.id, runner.id, adminCookie);
    expect(retried.status).toBe(201);
  });

  it("rejects a second manual dispatch while a pending dispatch is already in flight", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue("no duplicate pending dispatch");

    const first = await createDispatch(issue.id, runner.id, adminCookie);
    expect(first.status).toBe(201);

    const second = await createDispatch(issue.id, runner.id, adminCookie);
    await expectProblem(second, 409, "issue_not_claimable");
  });

  it("reports a dispatch as ended once its work session stops", async () => {
    const { issue, acceptance } = await acceptedFixture();
    const stopped = await request(`/api/issues/${issue.id}/work-sessions/stop`, {
      method: "POST",
      token: acceptance.dispatchToken,
      body: { outcome: "review", sessionId: acceptance.session.id },
    });
    expect(stopped.status).toBe(200);
    const list = await request(`/api/issues/${issue.id}/dispatches`, { cookie: adminCookie });
    expect(list.status).toBe(200);
    const dispatches = field(await list.json(), "dispatches");
    const first = Array.isArray(dispatches) ? dispatches[0] : undefined;
    expect(field(first, "state")).toBe("ended");
  });
});

async function promptedFixture() {
  const host = await enrollHost(adminCookie);
  const runner = await registerRunner(host.credential);
  const issue = await createIssue(`single-dispatch-acl-${randomUUID()}`);
  const created = await request(`/api/issues/${issue.id}/dispatches`, {
    method: "POST",
    body: { runnerId: runner.id, prompt: "restricted prompt" },
    cookie: adminCookie,
  });
  expect(created.status).toBe(201);
  return { host, runner, issue, dispatch: Dispatch.parse(await created.json()) };
}

const readAsHost = (credential: string, dispatchId: string) =>
  request(`/api/runners/dispatches/${dispatchId}`, { token: credential });

const readAsOwner = (dispatchId: string) =>
  request(`/api/runners/dispatches/${dispatchId}`, { cookie: adminCookie });

async function addSecondOwner() {
  const other = await insertHuman(`second-owner-${randomUUID()}@example.com`);
  await database.db.insert(workspaceMemberships).values({
    id: randomUUID(),
    workspaceId,
    humanId: other.id,
    isOwner: true,
  });
  return other;
}

describe("single-Dispatch live access boundary (#239/#257)", () => {
  it("answers an anonymous read with 401 while the owner still sees the prompt", async () => {
    const { dispatch } = await promptedFixture();
    await expectProblem(
      await request(`/api/runners/dispatches/${dispatch.id}`),
      401,
      "invalid_credential",
    );
    const owner = await readAsOwner(dispatch.id);
    expect(owner.status).toBe(200);
    expect(Dispatch.parse(await owner.json()).prompt).toBe("restricted prompt");
  });

  it("refuses a revoked Runner's host credential with a non-enumerating 404", async () => {
    const { host, runner, dispatch } = await promptedFixture();
    expect((await readAsHost(host.credential, dispatch.id)).status).toBe(200);
    await database.db
      .update(runners)
      .set({ revokedAt: sql`statement_timestamp()` })
      .where(eq(runners.id, runner.id));
    await expectProblem(await readAsHost(host.credential, dispatch.id), 404, "dispatch_not_found");
    expect((await readAsOwner(dispatch.id)).status).toBe(200);
  });

  it("refuses a host whose owner lost workspace membership", async () => {
    const { host, dispatch } = await promptedFixture();
    expect((await readAsHost(host.credential, dispatch.id)).status).toBe(200);
    await addSecondOwner();
    await database.db
      .delete(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, workspaceId),
          eq(workspaceMemberships.humanId, adminHumanId),
        ),
      );
    await expectProblem(await readAsHost(host.credential, dispatch.id), 404, "dispatch_not_found");
    await expectProblem(await readAsOwner(dispatch.id), 404, "dispatch_not_found");
  });

  it("refuses a host whose owner lost project Read", async () => {
    const { host, dispatch } = await promptedFixture();
    expect((await readAsHost(host.credential, dispatch.id)).status).toBe(200);
    // A demoted member without an explicit grant has no project access.
    await addSecondOwner();
    await database.db
      .update(workspaceMemberships)
      .set({ isOwner: false })
      .where(
        and(
          eq(workspaceMemberships.workspaceId, workspaceId),
          eq(workspaceMemberships.humanId, adminHumanId),
        ),
      );
    await expectProblem(await readAsHost(host.credential, dispatch.id), 404, "dispatch_not_found");
    await expectProblem(await readAsOwner(dispatch.id), 404, "dispatch_not_found");
  });

  it("hides a trashed project's Dispatch prompt from both host and owner", async () => {
    const { host, dispatch } = await promptedFixture();
    expect((await readAsHost(host.credential, dispatch.id)).status).toBe(200);
    await database.db
      .update(projects)
      .set({ deletedAt: sql`statement_timestamp()`, deletedByHumanId: adminHumanId })
      .where(eq(projects.id, projectId));
    await expectProblem(await readAsHost(host.credential, dispatch.id), 404, "dispatch_not_found");
    await expectProblem(await readAsOwner(dispatch.id), 404, "dispatch_not_found");
  });

  it("allows mid-flight reassignment without stopping an active session, but rejects queued acceptDispatch", async () => {
    const otherOwner = await addSecondOwner();
    const { issue: activeIssue, acceptance } = await acceptedFixture();
    const reassignedActive = await request(`/api/issues/${activeIssue.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { assigneeHumanId: otherOwner.id },
    });
    expect(reassignedActive.status).toBe(200);
    const [activeSession] = await database.db
      .select({ status: workSessions.status, stopRequestedAt: workSessions.stopRequestedAt })
      .from(workSessions)
      .where(eq(workSessions.id, acceptance.session.id));
    expect(activeSession).toEqual({ status: "active", stopRequestedAt: null });

    const { host, runner, dispatch } = await promptedFixture();
    const reassignedQueued = await request(`/api/issues/${dispatch.issueId}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { assigneeHumanId: otherOwner.id },
    });
    expect(reassignedQueued.status).toBe(200);
    await expectProblem(
      await request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
        method: "POST",
        token: host.credential,
        body: { dispatchAttemptId: dispatch.dispatchAttemptId },
      }),
      409,
      "issue_not_dispatchable",
    );
  });
});

describe("delegated review purpose (#403)", () => {
  it("keeps implementation semantics through handoff (spock trace)", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue(`purpose-trace-${randomUUID()}`);

    const created = await request(`/api/issues/${issue.id}/dispatches`, {
      method: "POST",
      body: { runnerId: runner.id },
      cookie: adminCookie,
    });
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());
    expect(dispatch.purpose).toBe("implementation");
    expect((await dispatchCommand(dispatch.id)).payload).toMatchObject({
      purpose: "implementation",
    });

    const observe = async () => {
      const [fresh] = await database.db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issue.id));
      if (fresh === undefined) throw new Error("the trace issue was not found");
      const [session] = await database.db
        .select({
          status: workSessions.status,
          purpose: workSessions.purpose,
        })
        .from(workSessions)
        .where(eq(workSessions.issueId, issue.id))
        .orderBy(workSessions.createdAt);
      return {
        issue_status:
          fresh.status === "todo"
            ? "Todo"
            : fresh.status === "in_progress"
              ? "InProgress"
              : fresh.status === "review"
                ? "Review"
                : fresh.status === "done"
                  ? "Done"
                  : (() => {
                      throw new Error(`unexpected trace issue status: ${fresh.status}`);
                    })(),
        dispatch_purpose: dispatch.purpose === "review" ? "Review" : "Implementation",
        session_purpose: session?.purpose === "review" ? "Review" : "Implementation",
        session_active: session?.status === "active",
        review_claimed: false,
        review_writer: "NoReviewWrite",
        review_action: "NoReviewAction",
      };
    };
    const trace = createTrace(await observe());

    const accepted = await request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
      method: "POST",
      token: host.credential,
    });
    expect(accepted.status).toBe(200);
    const acceptance = DispatchAcceptance.parse(await accepted.json());
    expect(acceptance.session.purpose).toBe("implementation");
    trace.step("claim_implementation", await observe());

    const stopped = await request(`/api/issues/${issue.id}/work-sessions/stop`, {
      method: "POST",
      body: { outcome: "review" },
      token: acceptance.dispatchToken,
    });
    expect(stopped.status).toBe(200);
    trace.step("stop_implementation", await observe());

    await expect(trace).toConformTo("spec/delegated_review.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("keeps completion semantics (spock trace)", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue(`purpose-done-${randomUUID()}`);

    const created = await request(`/api/issues/${issue.id}/dispatches`, {
      method: "POST",
      body: { runnerId: runner.id, purpose: "implementation" },
      cookie: adminCookie,
    });
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());

    const observe = async () => {
      const [fresh] = await database.db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issue.id));
      if (fresh === undefined) throw new Error("the trace issue was not found");
      const [session] = await database.db
        .select({ status: workSessions.status, purpose: workSessions.purpose })
        .from(workSessions)
        .where(eq(workSessions.issueId, issue.id));
      return {
        issue_status:
          fresh.status === "todo"
            ? "Todo"
            : fresh.status === "in_progress"
              ? "InProgress"
              : fresh.status === "review"
                ? "Review"
                : fresh.status === "done"
                  ? "Done"
                  : (() => {
                      throw new Error(`unexpected trace issue status: ${fresh.status}`);
                    })(),
        dispatch_purpose: "Implementation",
        session_purpose: session?.purpose === "review" ? "Review" : "Implementation",
        session_active: session?.status === "active",
        review_claimed: false,
        review_writer: "NoReviewWrite",
        review_action: "NoReviewAction",
      };
    };
    const trace = createTrace(await observe());

    const accepted = await request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
      method: "POST",
      token: host.credential,
    });
    expect(accepted.status).toBe(200);
    const acceptance = DispatchAcceptance.parse(await accepted.json());
    trace.step("claim_implementation", await observe());

    // The Dispatch token cannot close an issue directly; completion remains the
    // normal agent-session path, which must still record implementation.
    const sessionsFeature = features.find(isSessionsFeature);
    if (sessionsFeature === undefined) throw new Error("the work-sessions feature was not wired");
    const completed = await sessionsFeature.service.stop(
      {
        kind: "agent",
        identity: {
          agentId: acceptance.session.agentId,
          name: "dispatch-completion-test",
          humanId: adminHumanId,
          keyId: "test-key",
          workspaceId,
          validity: "never",
          projects: [{ projectId, projectName: "Dispatch repo", level: "contribute" }],
        },
      },
      issue.id,
      "done",
    );
    expect(completed.purpose).toBe("implementation");
    trace.step("complete_implementation", await observe());

    await expect(trace).toConformTo("spec/delegated_review.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("refuses review delegation before writing a dispatch, command or session", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue(`purpose-refusal-${randomUUID()}`);

    // The gate must not replace the non-enumeration and ownership errors.
    const teammate = await insertHuman(`purpose-teammate-${randomUUID()}@example.com`);
    await database.db.insert(workspaceMemberships).values({
      id: randomUUID(),
      workspaceId,
      humanId: teammate.id,
      isOwner: false,
    });
    await database.db.insert(projectAccessGrants).values({
      id: randomUUID(),
      projectId,
      humanId: teammate.id,
      level: "contribute",
      grantedByHumanId: adminHumanId,
    });
    await expectProblem(
      await request(`/api/issues/${issue.id}/dispatches`, {
        method: "POST",
        body: { runnerId: runner.id, purpose: "review" },
        cookie: await browserCookie(teammate.id),
      }),
      403,
      "runner_forbidden",
    );
    const outsider = await insertHuman(`purpose-outsider-${randomUUID()}@example.com`);
    await expectProblem(
      await request(`/api/issues/${issue.id}/dispatches`, {
        method: "POST",
        body: { runnerId: runner.id, purpose: "review" },
        cookie: await browserCookie(outsider.id),
      }),
      404,
      "issue_not_found",
    );
    await expectProblem(
      await request(`/api/runners/${runner.id}/dispatches`, {
        method: "POST",
        body: { issueId: issue.id, purpose: "review" },
        token: "orr_rh_invalid",
      }),
      401,
      "invalid_credential",
    );

    await expectProblem(
      await request(`/api/issues/${issue.id}/dispatches`, {
        method: "POST",
        body: { runnerId: runner.id, purpose: "review" },
        cookie: adminCookie,
      }),
      409,
      "review_unavailable",
    );
    await expectProblem(
      await request(`/api/runners/${runner.id}/dispatches`, {
        method: "POST",
        body: { issueId: issue.id, purpose: "review" },
        token: host.credential,
      }),
      409,
      "review_unavailable",
    );

    expect(
      await database.db
        .select({ id: runnerDispatches.id })
        .from(runnerDispatches)
        .where(eq(runnerDispatches.issueId, issue.id)),
    ).toEqual([]);
    expect(
      await database.db
        .select({ id: runnerCommands.id })
        .from(runnerCommands)
        .where(eq(runnerCommands.runnerId, runner.id)),
    ).toEqual([]);
    expect(
      await database.db
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(eq(workSessions.issueId, issue.id)),
    ).toEqual([]);
    const [fresh] = await database.db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issue.id));
    expect(fresh).toEqual({ status: "todo" });

    // A legacy one-shot request without a purpose stays implementation.
    const legacyIssue = await createIssue(`purpose-legacy-one-shot-${randomUUID()}`);
    const legacyOneShot = await request(`/api/runners/${runner.id}/dispatches`, {
      method: "POST",
      body: { issueId: legacyIssue.id },
      token: host.credential,
    });
    expect(legacyOneShot.status).toBe(201);
    expect(Dispatch.parse(await legacyOneShot.json()).purpose).toBe("implementation");

    // A directly seeded review attempt must still fail closed rather than
    // borrowing the implementation claim path.
    const reviewDispatchId = randomUUID();
    await database.db.insert(runnerDispatches).values({
      id: reviewDispatchId,
      runnerId: runner.id,
      workspaceId,
      projectId,
      issueId: issue.id,
      requestedByHumanId: adminHumanId,
      agentId: defaultAgentId,
      dispatchAttemptId: randomUUID(),
      purpose: "review",
      state: "pending",
    });
    await expectProblem(
      await request(`/api/runners/${runner.id}/dispatches/${reviewDispatchId}/accept`, {
        method: "POST",
        token: host.credential,
      }),
      409,
      "review_unavailable",
    );
    expect(
      await database.db
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(eq(workSessions.issueId, issue.id)),
    ).toEqual([]);
  });

  it("defaults omitted purpose to implementation and enforces purpose binding in Postgres", async () => {
    const { issue, dispatch, acceptance } = await acceptedFixture();
    const session = acceptance.session;
    expect(dispatch.purpose).toBe("implementation");
    expect(session.purpose).toBe("implementation");

    // A new client can still parse an older server's payload.
    const legacyDispatch = Object.fromEntries(
      Object.entries(dispatch).filter(([key]) => key !== "purpose"),
    );
    expect(Dispatch.parse(legacyDispatch).purpose).toBe("implementation");
    const legacySession = Object.fromEntries(
      Object.entries(session).filter(([key]) => key !== "purpose"),
    );
    expect(WorkSession.parse(legacySession).purpose).toBe("implementation");

    // A row written without the column takes the additive default.
    const [legacySessionRow] = await database.db
      .insert(workSessions)
      .values({
        id: randomUUID(),
        agentId: session.agentId,
        runId: session.runId,
        workspaceId,
        issueId: issue.id,
        status: "released",
        leaseExpiresAt: sql`statement_timestamp() + interval '5 minutes'`,
      })
      .returning();
    expect(legacySessionRow?.purpose).toBe("implementation");
    const [legacyDispatchRow] = await database.db
      .insert(runnerDispatches)
      .values({
        id: randomUUID(),
        runnerId: dispatch.runnerId,
        workspaceId,
        projectId,
        issueId: issue.id,
        requestedByHumanId: adminHumanId,
        agentId: session.agentId,
        dispatchAttemptId: randomUUID(),
        state: "pending",
      })
      .returning();
    expect(legacyDispatchRow?.purpose).toBe("implementation");

    const commandPayload = DispatchCommandPayload.parse(
      (await dispatchCommand(dispatch.id)).payload,
    );
    expect(commandPayload.purpose).toBe("implementation");
    const legacyCommand = Object.fromEntries(
      Object.entries(commandPayload).filter(([key]) => key !== "purpose"),
    );
    expect(DispatchCommandPayload.parse(legacyCommand).purpose).toBeUndefined();

    // Purpose is immutable once written.
    expect(
      rootCause(
        await rejectionOf(
          database.db
            .update(workSessions)
            .set({ purpose: "review" })
            .where(eq(workSessions.id, session.id)),
        ),
      ),
    ).toMatchObject({ code: "23514" });
    expect(
      rootCause(
        await rejectionOf(
          database.db
            .update(runnerDispatches)
            .set({ purpose: "review" })
            .where(eq(runnerDispatches.id, dispatch.id)),
        ),
      ),
    ).toMatchObject({ code: "23514" });

    // A Dispatch can only link a Work session with the same purpose.
    const [reviewSession] = await database.db
      .insert(workSessions)
      .values({
        id: randomUUID(),
        agentId: session.agentId,
        runId: session.runId,
        workspaceId,
        issueId: issue.id,
        status: "completed",
        purpose: "review",
        leaseExpiresAt: sql`statement_timestamp() + interval '5 minutes'`,
      })
      .returning();
    expect(
      rootCause(
        await rejectionOf(
          database.db
            .update(runnerDispatches)
            .set({ workSessionId: reviewSession!.id })
            .where(eq(runnerDispatches.id, dispatch.id)),
        ),
      ),
    ).toMatchObject({
      code: "23503",
      constraint_name: "runner_dispatches_work_session_purpose",
    });

    // The pre-existing one-active-claim index still covers both purposes.
    expect(
      rootCause(
        await rejectionOf(
          database.db.insert(workSessions).values({
            id: randomUUID(),
            agentId: session.agentId,
            runId: session.runId,
            workspaceId,
            issueId: issue.id,
            status: "active",
            purpose: "implementation",
            leaseExpiresAt: sql`statement_timestamp() + interval '5 minutes'`,
          }),
        ),
      ),
    ).toMatchObject({
      code: "23505",
      constraint_name: "one_active_work_session_per_issue",
    });
  });
});

describe("review handoff comparison capture (#405)", () => {
  const BASE = "a".repeat(40);
  const HEAD = "b".repeat(40);

  it("records a clean comparison with its source dispatch, runner and visit", async () => {
    const { issue, runner, dispatch, acceptance } = await acceptedHandoffDispatch("handoff-clean");
    const stopped = await request(`/api/issues/${issue.id}/work-sessions/stop`, {
      method: "POST",
      body: {
        outcome: "review",
        handoff: {
          state: "captured",
          baseCommit: BASE,
          headCommit: HEAD,
          branchName: "orrery/handoff-clean-abc123",
        },
      },
      token: acceptance.dispatchToken,
    });
    expect(stopped.status).toBe(200);
    const context = await reviewContextOf(issue.id);
    expect(context.visits[0]?.source).toBe("handoff");
    expect(context.visits[0]?.handoff).toMatchObject({
      state: "captured",
      reason: null,
      baseCommit: BASE,
      headCommit: HEAD,
      branchName: "orrery/handoff-clean-abc123",
      sourceDispatchId: dispatch.id,
      sourceRunnerId: runner.id,
      sourceRunnerName: runner.displayName,
      sourceRunnerOwner: { humanId: adminHumanId, displayName: ADMIN_EMAIL },
    });
  });

  it("refuses a handoff comparison from the same agent's general API key", async () => {
    const { issue, acceptance } = await acceptedHandoffDispatch("handoff-general-key");
    const keyResponse = await request("/api/agents/keys", {
      method: "POST",
      cookie: adminCookie,
      body: {
        agentId: defaultAgentId,
        workspaceId,
        validity: "never",
        projects: [{ projectId, level: "contribute" }],
      },
    });
    expect(keyResponse.status).toBe(201);
    const generalKey = field(await keyResponse.json(), "secret");
    if (typeof generalKey !== "string") throw new Error("agent key secret missing");

    const refused = await request(`/api/issues/${issue.id}/work-sessions/stop`, {
      method: "POST",
      body: {
        outcome: "review",
        handoff: {
          state: "captured",
          baseCommit: BASE,
          headCommit: HEAD,
          branchName: "orrery/handoff-general-key",
        },
      },
      token: generalKey,
    });
    await expectProblem(refused, 409, "handoff_requires_dispatch");

    const stopped = await request(`/api/issues/${issue.id}/work-sessions/stop`, {
      method: "POST",
      body: { outcome: "review" },
      token: acceptance.dispatchToken,
    });
    expect(stopped.status).toBe(200);
  });

  it("keeps a dirty handoff awaiting commit and names the source runner owner", async () => {
    const { issue, runner, dispatch, acceptance } = await acceptedHandoffDispatch("handoff-dirty");
    const stopped = await request(`/api/issues/${issue.id}/work-sessions/stop`, {
      method: "POST",
      body: {
        outcome: "review",
        handoff: {
          state: "awaiting_commit",
          baseCommit: BASE,
          branchName: "orrery/handoff-dirty-abc123",
        },
      },
      token: acceptance.dispatchToken,
    });
    expect(stopped.status).toBe(200);

    const context = await reviewContextOf(issue.id);
    expect(context.visits[0]?.handoff).toMatchObject({
      state: "awaiting_commit",
      reason: null,
      baseCommit: BASE,
      headCommit: null,
      branchName: "orrery/handoff-dirty-abc123",
      sourceDispatchId: dispatch.id,
      sourceRunnerId: runner.id,
      sourceRunnerOwner: { humanId: adminHumanId },
    });
  });

  it("records an early agent stop as manual session_ended and never invents a commit", async () => {
    const { issue, dispatch, acceptance } = await acceptedHandoffDispatch("handoff-early");
    const stopped = await request(`/api/issues/${issue.id}/work-sessions/stop`, {
      method: "POST",
      body: { outcome: "review" },
      token: acceptance.dispatchToken,
    });
    expect(stopped.status).toBe(200);

    const context = await reviewContextOf(issue.id);
    expect(context.visits[0]?.handoff).toMatchObject({
      state: "manual",
      reason: "session_ended",
      baseCommit: null,
      headCommit: null,
      sourceDispatchId: dispatch.id,
    });
  });

  it("records the handoff comparison through MCP stop_session", async () => {
    const { issue, dispatch, acceptance } = await acceptedHandoffDispatch("handoff-mcp");
    const tools = await mcpTools(acceptance.dispatchToken);
    const stop = tools.get("stop_session");
    if (stop === undefined) throw new Error("stop_session tool missing");
    const result = await stop({
      issueId: issue.id,
      outcome: "review",
      sessionId: acceptance.session.id,
      handoff: {
        state: "captured",
        baseCommit: BASE,
        headCommit: HEAD,
        branchName: "orrery/handoff-mcp-abc123",
      },
    });
    expect(result.isError).not.toBe(true);
    expect((await reviewContextOf(issue.id)).visits[0]?.handoff).toMatchObject({
      state: "captured",
      baseCommit: BASE,
      headCommit: HEAD,
      sourceDispatchId: dispatch.id,
    });
  });

  it("distinguishes a capture failure from a clean worktree with no commit", async () => {
    const failed = await acceptedHandoffDispatch("handoff-failed");
    const failedStop = await request(`/api/issues/${failed.issue.id}/work-sessions/stop`, {
      method: "POST",
      body: {
        outcome: "review",
        handoff: { state: "manual", reason: "capture_failed" },
      },
      token: failed.acceptance.dispatchToken,
    });
    expect(failedStop.status).toBe(200);
    expect((await reviewContextOf(failed.issue.id)).visits[0]?.handoff).toMatchObject({
      state: "manual",
      reason: "capture_failed",
      baseCommit: null,
      headCommit: null,
    });

    const empty = await acceptedHandoffDispatch("handoff-empty");
    const emptyStop = await request(`/api/issues/${empty.issue.id}/work-sessions/stop`, {
      method: "POST",
      body: {
        outcome: "review",
        handoff: { state: "captured", baseCommit: BASE, headCommit: BASE, branchName: null },
      },
      token: empty.acceptance.dispatchToken,
    });
    expect(emptyStop.status).toBe(200);
    expect((await reviewContextOf(empty.issue.id)).visits[0]?.handoff).toMatchObject({
      state: "manual",
      reason: "no_commit",
      baseCommit: null,
      headCommit: null,
    });
  });
});

async function issueAgentKeyAndRun(agentId: string) {
  const keyRes = await request("/api/agents/keys", {
    method: "POST",
    cookie: adminCookie,
    body: {
      agentId,
      workspaceId,
      validity: "90",
      projects: [{ projectId, level: "contribute" }],
    },
  });
  expect(keyRes.status).toBe(201);
  const secret = String(field(await keyRes.json(), "secret"));
  const runRes = await request("/api/runs/hook", {
    method: "POST",
    token: secret,
    body: {
      schema: "orrery.run.hook.v1",
      event: "run_started",
      runKey: { harness: "opencode", nativeSessionId: `native-${randomUUID()}` },
    },
  });
  expect(runRes.status).toBe(200);
  const runId = String(field(await runRes.json(), "runId"));
  return { secret, runId };
}

async function createCompetitorAgent(name: string) {
  const res = await request("/api/agents", {
    method: "POST",
    cookie: adminCookie,
    body: { name },
  });
  expect(res.status).toBe(201);
  return String(field(await res.json(), "id"));
}

describe("pending and uncertain dispatch reservations (#441)", () => {
  it("reserves an ordinary pending dispatch across REST/MCP, allows only the matching accept, and keeps assignee and Todo intact", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const otherRunner = await registerRunner(
      host.credential,
      await createCompetitorAgent(`comp-${randomUUID()}`),
      tokenHash(`/home/secret/other-${randomUUID()}`),
    );
    expect(otherRunner.id).not.toBe(runner.id);
    const issue = await createIssue(`reserve-pending-${randomUUID()}`);

    // Assign the issue to the admin human so we verify assignee stays intact.
    const assigned = await request(`/api/issues/${issue.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { assigneeHumanId: adminHumanId },
    });
    expect(assigned.status).toBe(200);

    const { secret: competitorKey, runId: competitorRunId } = await issueAgentKeyAndRun(
      otherRunner.agentId,
    );

    const created = await createDispatch(issue.id, runner.id, adminCookie);
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());

    // Status stays todo and assignee stays unchanged while pending.
    const [pendingIssue] = await database.db
      .select({ status: issues.status, assigneeHumanId: issues.assigneeHumanId })
      .from(issues)
      .where(eq(issues.id, issue.id));
    expect(pendingIssue).toEqual({ status: "todo", assigneeHumanId: adminHumanId });

    // Conflicting manual dispatch fails with 409 issue_not_claimable.
    await expectProblem(
      await createDispatch(issue.id, otherRunner.id, adminCookie),
      409,
      "issue_not_claimable",
    );

    // REST & MCP ready work exclude the pending issue.
    const restReady = await request(`/api/projects/${projectId}/ready-work`, {
      token: competitorKey,
    });
    expect(restReady.status).toBe(200);
    const readyList = await restReady.json();
    const readyIds = Array.isArray(readyList)
      ? readyList.map((item) => String(field(item, "id")))
      : [];
    expect(readyIds).not.toContain(issue.id);

    const tools = await mcpTools(competitorKey);
    const mcpReady = await tools.get("ready_work")!({ projectId });
    expect(mcpReady.isError).not.toBe(true);
    expect(JSON.stringify(mcpReady.structuredContent)).not.toContain(issue.id);

    // Direct REST & MCP claim fail with 409 issue_claimed.
    await expectProblem(
      await request(`/api/issues/${issue.id}/work-sessions`, {
        method: "POST",
        body: { runId: competitorRunId },
        token: competitorKey,
      }),
      409,
      "issue_claimed",
    );
    const mcpClaim = await tools.get("claim_issue")!({
      issueId: issue.id,
      runId: competitorRunId,
    });
    expect(mcpClaim.isError).toBe(true);
    expect(JSON.stringify(mcpClaim)).toContain("issue_claimed");

    // Wrong runner cannot accept this pending dispatch.
    await expectProblem(
      await request(`/api/runners/${otherRunner.id}/dispatches/${dispatch.id}/accept`, {
        method: "POST",
        token: host.credential,
      }),
      404,
      "dispatch_not_found",
    );

    // Matching pending attempt accepts and starts exactly one implementation work session.
    const accepted = await request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
      method: "POST",
      token: host.credential,
    });
    expect(accepted.status).toBe(200);
    const acceptance = DispatchAcceptance.parse(await accepted.json());
    expect(acceptance.dispatch.state).toBe("active");
    expect(acceptance.session.purpose).toBe("implementation");

    const sessions = await database.db
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(eq(workSessions.issueId, issue.id));
    expect(sessions).toHaveLength(1);
  });

  it("refuses and settles an expired ordinary pending dispatch on accept before admitting a competing claim", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const competitorAgentId = await createCompetitorAgent(`comp-exp-${randomUUID()}`);
    const { secret: competitorKey, runId: competitorRunId } =
      await issueAgentKeyAndRun(competitorAgentId);
    const issue = await createIssue(`reserve-expire-${randomUUID()}`);

    const created = await createDispatch(issue.id, runner.id, adminCookie);
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());

    // Expire the dispatch command in DB time.
    await database.db
      .update(runnerCommands)
      .set({
        createdAt: sql`statement_timestamp() - interval '2 hours'`,
        expiresAt: sql`statement_timestamp() - interval '1 second'`,
      })
      .where(and(eq(runnerCommands.dispatchId, dispatch.id), eq(runnerCommands.kind, "dispatch")));

    // Accepting the expired pending command refuses with 409 dispatch_not_pending and settles it.
    await expectProblem(
      await request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
        method: "POST",
        token: host.credential,
      }),
      409,
      "dispatch_not_pending",
    );

    const [settled] = await database.db
      .select({ state: runnerDispatches.state, endedAt: runnerDispatches.endedAt })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, dispatch.id));
    expect(settled?.state).toBe("ended");
    expect(settled?.endedAt).not.toBeNull();

    // Now the competing agent can claim the issue.
    const claimed = await request(`/api/issues/${issue.id}/work-sessions`, {
      method: "POST",
      body: { runId: competitorRunId },
      token: competitorKey,
    });
    expect(claimed.status).toBe(201);
  });

  it("races acceptDispatch against competing claim and createDispatch with exactly one winner", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const competitorAgentId = await createCompetitorAgent(`comp-race-${randomUUID()}`);
    const otherRunner = await registerRunner(
      host.credential,
      competitorAgentId,
      tokenHash(`/home/secret/race-${randomUUID()}`),
    );
    const { secret: competitorKey, runId: competitorRunId } =
      await issueAgentKeyAndRun(competitorAgentId);
    const issue = await createIssue(`reserve-race-${randomUUID()}`);

    const created = await createDispatch(issue.id, runner.id, adminCookie);
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());

    const [acceptRes, claimRes, manualRes] = await Promise.all([
      request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
        method: "POST",
        token: host.credential,
      }),
      request(`/api/issues/${issue.id}/work-sessions`, {
        method: "POST",
        body: { runId: competitorRunId },
        token: competitorKey,
      }),
      createDispatch(issue.id, otherRunner.id, adminCookie),
    ]);

    expect(acceptRes.status).toBe(200);
    await expectProblem(claimRes, 409, "issue_claimed");
    await expectProblem(manualRes, 409, "issue_not_claimable");

    const activeSessions = await database.db
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(and(eq(workSessions.issueId, issue.id), eq(workSessions.status, "active")));
    expect(activeSessions).toHaveLength(1);
  });

  it("releases a pending dispatch on host revocation while keeping review sessions in Review", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const competitorAgentId = await createCompetitorAgent(`comp-cancel-${randomUUID()}`);
    const { secret: competitorKey, runId: competitorRunId } =
      await issueAgentKeyAndRun(competitorAgentId);
    const issue = await createIssue(`reserve-cancel-${randomUUID()}`);

    const created = await createDispatch(issue.id, runner.id, adminCookie);
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());

    // Revoking the host cancels the pending dispatch.
    const revoked = await request(`/api/runner-hosts/${host.hostId}/revoke`, {
      method: "POST",
      cookie: adminCookie,
    });
    expect(revoked.status).toBe(200);

    const [ended] = await database.db
      .select({ state: runnerDispatches.state })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, dispatch.id));
    expect(ended?.state).toBe("ended");

    // Competing agent can now claim the released Todo issue.
    const claimed = await request(`/api/issues/${issue.id}/work-sessions`, {
      method: "POST",
      body: { runId: competitorRunId },
      token: competitorKey,
    });
    expect(claimed.status).toBe(201);

    // Move a separate issue into Review with an active review session and linked
    // review dispatch, then verify sweep() settles the dispatch via review settlement
    // and keeps the issue in Review (never reverts to Todo).
    const reviewIssue = await createIssue(`review-stays-${randomUUID()}`);
    await database.db.update(issues).set({ status: "review" }).where(eq(issues.id, reviewIssue.id));
    const reviewRunId = randomUUID();
    await database.db.insert(runs).values({
      id: reviewRunId,
      agentId: runner.agentId,
      workspaceId,
      harness: "opencode",
      nativeSessionId: `review-stay-${randomUUID()}`,
    });
    const reviewSessionId = randomUUID();
    await database.db.insert(workSessions).values({
      id: reviewSessionId,
      agentId: runner.agentId,
      runId: reviewRunId,
      workspaceId,
      issueId: reviewIssue.id,
      status: "active",
      purpose: "review",
      leaseExpiresAt: sql`statement_timestamp() - interval '1 second'`,
    });
    const reviewDispatchId = randomUUID();
    await database.db.insert(runnerDispatches).values({
      id: reviewDispatchId,
      runnerId: runner.id,
      workspaceId,
      projectId,
      issueId: reviewIssue.id,
      requestedByHumanId: adminHumanId,
      agentId: runner.agentId,
      dispatchAttemptId: randomUUID(),
      purpose: "review",
      state: "active",
      runId: reviewRunId,
      workSessionId: reviewSessionId,
      acceptedAt: sql`statement_timestamp() - interval '10 minutes'`,
    });
    const sessionsFeature = features.find(isSessionsFeature);
    await sessionsFeature?.service.sweep();
    const [reviewDispatchAfter] = await database.db
      .select({ state: runnerDispatches.state })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, reviewDispatchId));
    expect(reviewDispatchAfter?.state).toBe("ended");
    const [reviewAfter] = await database.db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, reviewIssue.id));
    expect(reviewAfter?.status).toBe("review");
  });

  it("races acceptDispatch against host revocation with at most one active session", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue(`reserve-revoke-race-${randomUUID()}`);

    const created = await createDispatch(issue.id, runner.id, adminCookie);
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());

    const [acceptRes, revokeRes] = await Promise.all([
      request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
        method: "POST",
        token: host.credential,
      }),
      request(`/api/runner-hosts/${host.hostId}/revoke`, {
        method: "POST",
        cookie: adminCookie,
      }),
    ]);

    expect(revokeRes.status).toBe(200);
    expect([200, 401, 409]).toContain(acceptRes.status);

    // After revocation commits, the dispatch is always ended with at most one active session.
    const [dispatchRow] = await database.db
      .select({ state: runnerDispatches.state })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, dispatch.id));
    expect(dispatchRow?.state).toBe("ended");
    const activeSessions = await database.db
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(and(eq(workSessions.issueId, issue.id), eq(workSessions.status, "active")));
    expect(activeSessions.length).toBeLessThanOrEqual(1);
    expect(acceptRes.status === 200 || activeSessions.length === 0).toBe(true);
  });

  it("races acceptDispatch against sweep expiry and competing reacquire with consistent single-winner state", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const competitorAgentId = await createCompetitorAgent(`comp-reacq-${randomUUID()}`);
    const { secret: competitorKey, runId: competitorRunId } =
      await issueAgentKeyAndRun(competitorAgentId);

    // 1. Race acceptDispatch vs competing reacquire on a live pending dispatch.
    const pendingIssue = await createIssue(`race-accept-reacq-${randomUUID()}`);
    const claimedPrior = await request(`/api/issues/${pendingIssue.id}/work-sessions`, {
      method: "POST",
      body: { runId: competitorRunId },
      token: competitorKey,
    });
    expect(claimedPrior.status).toBe(201);
    const priorSession = WorkSession.parse(await claimedPrior.json());
    await database.db
      .update(workSessions)
      .set({ leaseExpiresAt: sql`statement_timestamp() - interval '1 second'` })
      .where(eq(workSessions.id, priorSession.id));
    await database.db.update(issues).set({ status: "todo" }).where(eq(issues.id, pendingIssue.id));

    const created = await createDispatch(pendingIssue.id, runner.id, adminCookie);
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());

    const [acceptRes, reacquireRes] = await Promise.all([
      request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
        method: "POST",
        token: host.credential,
      }),
      request(`/api/issues/${pendingIssue.id}/work-sessions/reacquire`, {
        method: "POST",
        body: { runId: competitorRunId },
        token: competitorKey,
      }),
    ]);
    expect(acceptRes.status).toBe(200);
    await expectProblem(reacquireRes, 409, "issue_claimed");

    // 2. Race acceptDispatch vs sweep() on a freshly expired pending dispatch.
    const expiringIssue = await createIssue(`race-accept-sweep-${randomUUID()}`);
    const expiringCreated = await createDispatch(expiringIssue.id, runner.id, adminCookie);
    expect(expiringCreated.status).toBe(201);
    const expiringDispatch = Dispatch.parse(await expiringCreated.json());
    await database.db
      .update(runnerCommands)
      .set({
        createdAt: sql`statement_timestamp() - interval '2 hours'`,
        expiresAt: sql`statement_timestamp() - interval '1 second'`,
      })
      .where(
        and(
          eq(runnerCommands.dispatchId, expiringDispatch.id),
          eq(runnerCommands.kind, "dispatch"),
        ),
      );

    const sessionsFeature = features.find(isSessionsFeature);
    const [expiredAccept] = await Promise.all([
      request(`/api/runners/${runner.id}/dispatches/${expiringDispatch.id}/accept`, {
        method: "POST",
        token: host.credential,
      }),
      sessionsFeature?.service.sweep(),
    ]);
    await expectProblem(expiredAccept, 409, "dispatch_not_pending");
    const [endedExpired] = await database.db
      .select({ state: runnerDispatches.state })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, expiringDispatch.id));
    expect(endedExpired?.state).toBe("ended");
    const liveExpired = await database.db
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(and(eq(workSessions.issueId, expiringIssue.id), eq(workSessions.status, "active")));
    expect(liveExpired).toHaveLength(0);
  });

  it("conforms to issue_lifecycle reservation trace (spock trace, #441)", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue(`reserve-trace-${randomUUID()}`);

    const observeIssue = async () => {
      const [row] = await database.db.select().from(issues).where(eq(issues.id, issue.id));
      if (row === undefined) throw new Error("trace issue missing");
      const sessions = await database.db
        .select({ status: workSessions.status })
        .from(workSessions)
        .where(eq(workSessions.issueId, issue.id));
      const dispatches = await database.db
        .select({ state: runnerDispatches.state })
        .from(runnerDispatches)
        .where(eq(runnerDispatches.issueId, issue.id));
      const reservation = dispatches.some((d) => d.state === "uncertain")
        ? "UncertainReservation"
        : dispatches.some((d) => d.state === "pending")
          ? "PendingReservation"
          : "NoReservation";
      return {
        status:
          row.status === "todo"
            ? "Todo"
            : row.status === "in_progress"
              ? "InProgress"
              : row.status === "backlog"
                ? "Backlog"
                : row.status === "review"
                  ? "Review"
                  : row.status === "done"
                    ? "Done"
                    : "Cancelled",
        needs_input: row.needsInput,
        session: sessions.some((s) => s.status === "active") ? "LiveSession" : "NoSession",
        trashed: row.deletedAt !== null,
        purged: row.purgedAt !== null,
        closed_at: row.closedAt !== null,
        answered_in_trash: false,
        open_visit: false,
        requirements_fresh: true,
        reservation,
      };
    };

    const trace = createTrace(await observeIssue());
    const created = await createDispatch(issue.id, runner.id, adminCookie);
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());
    trace.step("reserve_pending", await observeIssue());

    const accepted = await request(`/api/runners/${runner.id}/dispatches/${dispatch.id}/accept`, {
      method: "POST",
      token: host.credential,
    });
    expect(accepted.status).toBe(200);
    trace.step("accept_reserved", await observeIssue());

    // Mark uncertain and expire lease — reservation stays protected until human resolves.
    await database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, dispatch.id));
    trace.step("mark_uncertain", await observeIssue());

    await database.db
      .update(workSessions)
      .set({ leaseExpiresAt: sql`statement_timestamp() - interval '1 second'` })
      .where(eq(workSessions.issueId, issue.id));
    const sessionsFeature = features.find(isSessionsFeature);
    await sessionsFeature?.service.sweep();
    trace.step("expire", await observeIssue());

    // Competing claim is refused while uncertain dispatch stays unresolved.
    const competitorAgentId = await createCompetitorAgent(`comp-trace-${randomUUID()}`);
    const { secret: competitorKey, runId: competitorRunId } =
      await issueAgentKeyAndRun(competitorAgentId);
    await expectProblem(
      await request(`/api/issues/${issue.id}/work-sessions`, {
        method: "POST",
        body: { runId: competitorRunId },
        token: competitorKey,
      }),
      409,
      "issue_claimed",
    );

    const resolved = await request(`/api/runners/dispatches/${dispatch.id}/resolve`, {
      method: "POST",
      body: { outcome: "released" },
      cookie: adminCookie,
    });
    expect(resolved.status).toBe(200);
    trace.step("resolve_uncertain", await observeIssue());

    await expect(trace).toConformTo("spec/issue_lifecycle.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("conforms to work_session_and_inbox reservation trace across expiry and claim (spock trace, #441)", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential);
    const issue = await createIssue(`ws-reserve-trace-${randomUUID()}`);
    const competitorAgentId = await createCompetitorAgent(`comp-ws-trace-${randomUUID()}`);
    const { secret: competitorKey, runId: competitorRunId } =
      await issueAgentKeyAndRun(competitorAgentId);

    const observe = async () => {
      const [row] = await database.db.select().from(issues).where(eq(issues.id, issue.id));
      if (row === undefined) throw new Error("trace issue missing");
      const sessions = await database.db
        .select()
        .from(workSessions)
        .where(eq(workSessions.issueId, issue.id));
      const latest = sessions.at(-1);
      const dispatches = await database.db
        .select({ state: runnerDispatches.state })
        .from(runnerDispatches)
        .where(eq(runnerDispatches.issueId, issue.id));
      const reservation = dispatches.some((d) => d.state === "uncertain")
        ? "UncertainReserved"
        : dispatches.some((d) => d.state === "pending")
          ? "PendingReserved"
          : "Unreserved";
      return {
        issue_status: row.status === "done" || row.status === "cancelled" ? "Closed" : "Open",
        needs_input: row.needsInput,
        session_status:
          latest === undefined
            ? "NoSession"
            : latest.status === "active"
              ? "ActiveSession"
              : latest.status === "expired"
                ? "Expired"
                : latest.status === "released"
                  ? "Released"
                  : "Completed",
        session_owner: latest === undefined ? null : "a1",
        lease_lapsed: false,
        progress: 0,
        progress_at_expiry: 0,
        was_effectively_expired: false,
        question_status: "NoQuestion",
        deadline_passed: false,
        has_follow_up: false,
        member_active: [
          ["a1", true],
          ["a2", true],
        ],
        reservation,
      };
    };

    const trace = createTrace(await observe());
    const created = await createDispatch(issue.id, runner.id, adminCookie);
    expect(created.status).toBe(201);
    const dispatch = Dispatch.parse(await created.json());
    trace.step("reserve_pending", await observe());

    await database.db
      .update(runnerCommands)
      .set({
        createdAt: sql`statement_timestamp() - interval '2 hours'`,
        expiresAt: sql`statement_timestamp() - interval '1 second'`,
      })
      .where(and(eq(runnerCommands.dispatchId, dispatch.id), eq(runnerCommands.kind, "dispatch")));

    // Settle the expired pending dispatch, then admit the competing claim.
    const sessionsFeature = features.find(isSessionsFeature);
    await sessionsFeature?.service.sweep();
    trace.step("expire_or_cancel_pending", await observe());

    const claimed = await request(`/api/issues/${issue.id}/work-sessions`, {
      method: "POST",
      body: { runId: competitorRunId },
      token: competitorKey,
    });
    expect(claimed.status).toBe(201);
    trace.step("claim", ["a1"], await observe());

    await expect(trace).toConformTo("spec/work_session_and_inbox.spock", {
      model: "two_agents",
      requireAllFields: true,
    });
  });
});
