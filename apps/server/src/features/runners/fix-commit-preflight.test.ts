/**
 * #443: single-commit fix preflight and confirmation against the real server,
 * Postgres constraints/triggers, HTTP boundary and Spock traces. Rollout is
 * controlled independently by ORRERY_SEND_BACK_REDISPATCH (#442).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  DeviceCodeResponse,
  FixCommitConfirmation,
  FixCommitPreflight,
  FixCommitPreflightStateResponse,
  HostCredentialResponse,
  Issue,
  Problem,
  Runner,
  type HarnessCatalog,
} from "@orrery/contract";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import {
  agents,
  humans,
  issueComments,
  issueRequirementsRevisions,
  issueReviewHandoffs,
  issueReviewVisits,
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
import { createApp } from "../../platform/http.ts";
import { createLogger } from "../../platform/log.ts";
import { migrate } from "../../platform/migrate.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { createFeatures } from "../index.ts";
import { validateFixCommitConfirmation } from "./fix-commit-preflight.ts";
import { projectAccessAtLeast } from "../projects/index.ts";

const SECRET = "fix-commit-preflight-test-bootstrap-secret-12345";
const ADMIN_EMAIL = "fix-preflight-admin@example.com";
const ADMIN_PASSWORD = "fix-preflight-admin-password";
const PUBLIC_URL = "http://orrery.test";
const fingerprint = tokenHash("/home/secret/fix-preflight-repo");

const BASE = "a".repeat(40);
const HEAD_1 = "b".repeat(40);
const HEAD_2 = "c".repeat(40);
const MANUAL = "d".repeat(40);
const NOW = "2026-12-29T00:00:00.000Z";

const capableCatalog: HarnessCatalog = {
  harnesses: [
    {
      id: "opencode",
      displayName: "OpenCode",
      defaultModel: "gpt-5",
      models: [
        {
          id: "gpt-5",
          reasoningDiscovery: "known",
          supportedEfforts: ["low", "high"],
          probedAt: NOW,
        },
      ],
      probedAt: NOW,
    },
  ],
  probedAt: NOW,
  pinnedCommitSupport: {
    version: 1,
    preflight: { version: 1, supported: true },
    execution: {
      version: 1,
      supported: false,
      reason: "Pinned-commit execution is not implemented yet.",
    },
  },
};

let pg: StartedPostgreSqlContainer;
let database: Database;
let app: Hono;
let closedApp: Hono;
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

const requestOn = (
  target: Hono,
  path: string,
  opts: { method?: string; body?: unknown; cookie?: string; token?: string } = {},
) =>
  target.request(path, {
    method: opts.method ?? "GET",
    headers: {
      ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
      ...(opts.cookie === undefined ? {} : { cookie: opts.cookie }),
      ...(opts.token === undefined ? {} : { authorization: `Bearer ${opts.token}` }),
    },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });

const request = (
  path: string,
  opts: { method?: string; body?: unknown; cookie?: string; token?: string } = {},
) => requestOn(app, path, opts);

const closedRequest = (
  path: string,
  opts: { method?: string; body?: unknown; cookie?: string; token?: string } = {},
) => requestOn(closedApp, path, opts);

async function expectProblem(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toBe("application/problem+json");
  expect(Problem.parse(await res.json())).toMatchObject({ status, code });
}

async function login(email: string, password: string): Promise<string> {
  const res = await request("/api/auth/login", { method: "POST", body: { email, password } });
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (cookie === undefined) throw new Error("missing session cookie");
  return cookie;
}

async function createHuman(email: string, role: "contribute" | "read" | "none" = "contribute") {
  const id = randomUUID();
  await database.db.insert(humans).values({
    id,
    email,
    displayName: email.split("@")[0] ?? "User",
    passwordHash: (
      await database.db
        .select({ passwordHash: humans.passwordHash })
        .from(humans)
        .where(eq(humans.email, ADMIN_EMAIL))
    )[0]!.passwordHash,
    emailVerifiedAt: sql`statement_timestamp()`,
  });
  await database.db.insert(workspaceMemberships).values({
    id: randomUUID(),
    workspaceId,
    humanId: id,
    isOwner: false,
  });
  if (role !== "none") {
    await database.db.insert(projectAccessGrants).values({
      id: randomUUID(),
      projectId,
      humanId: id,
      level: role,
      grantedByHumanId: adminHumanId,
    });
  }
  const cookie = await login(email, ADMIN_PASSWORD);
  return { id, cookie };
}

async function enrollRunner(
  cookie: string,
  opts: {
    name?: string;
    catalog?: HarnessCatalog | undefined;
    agentId?: string;
    project?: string;
  } = {},
) {
  const verifier = randomBytes(24).toString("base64url");
  const codeRes = await request("/api/runners/device-codes", {
    method: "POST",
    body: {
      verifierHash: tokenHash(verifier),
      hostDisplayName: opts.name ?? "fix-runner",
      platform: "linux-x64",
    },
  });
  expect(codeRes.status).toBe(201);
  const device = DeviceCodeResponse.parse(await codeRes.json());
  expect(
    (
      await request(`/api/runners/device-codes/${device.userCode}/approve`, {
        method: "POST",
        cookie,
      })
    ).status,
  ).toBe(200);
  const tokenRes = await request("/api/runners/device-codes/token", {
    method: "POST",
    body: { deviceCode: device.deviceCode, verifier },
  });
  expect(tokenRes.status).toBe(200);
  const cred = HostCredentialResponse.parse(await tokenRes.json()).credential;
  const regRes = await request("/api/runners/register", {
    method: "POST",
    token: cred,
    body: {
      workspaceId,
      projectId: opts.project ?? projectId,
      agentId: opts.agentId ?? defaultAgentId,
      repoFingerprint: tokenHash(`${fingerprint}:${randomUUID()}`),
      displayName: opts.name ?? "fix-runner",
      capabilities: ["coding"],
      maxConcurrency: 2,
      ...(opts.catalog === undefined ? {} : { harnessCatalog: opts.catalog }),
    },
  });
  expect(regRes.status).toBe(201);
  const runner = Runner.parse(await regRes.json());
  return { runner, credential: cred };
}

async function createReviewIssue(title = "fix-commit-issue") {
  const created = await request(`/api/projects/${projectId}/issues`, {
    method: "POST",
    cookie: adminCookie,
    body: { title, description: "Initial requirements" },
  });
  expect(created.status).toBe(201);
  const issue = Issue.parse(await created.json());
  const moved = await request(`/api/issues/${issue.id}`, {
    method: "PATCH",
    cookie: adminCookie,
    body: { status: "review" },
  });
  expect(moved.status).toBe(200);
  const [visit] = await database.db
    .select()
    .from(issueReviewVisits)
    .where(
      and(eq(issueReviewVisits.issueId, issue.id), sql`${issueReviewVisits.exitedAt} is null`),
    );
  const [rev] = await database.db
    .select()
    .from(issueRequirementsRevisions)
    .where(eq(issueRequirementsRevisions.issueId, issue.id))
    .orderBy(desc(issueRequirementsRevisions.revision))
    .limit(1);
  return { issue, visit: one(visit ? [visit] : []), revision: one(rev ? [rev] : []) };
}

async function seedHandoff(
  visitId: string,
  baseCommit: string,
  headCommit: string,
  branch = "feat/fix",
) {
  await database.db.insert(issueReviewHandoffs).values({
    id: randomUUID(),
    visitId,
    state: "captured",
    baseCommit,
    headCommit,
    branchName: branch,
  });
}

async function seedReport(
  issueId: string,
  visitId: string,
  requirementsRevisionId: string,
  headSha: string,
  baseSha = BASE,
) {
  const dispatchId = randomUUID();
  const sessionId = randomUUID();
  const runId = randomUUID();
  const reportId = randomUUID();
  const [runnerRow] = await database.db.select().from(runners).limit(1);
  if (runnerRow === undefined) throw new Error("seed a runner first");
  await database.sql.begin(async (tx) => {
    await tx.unsafe("SET LOCAL session_replication_role = 'replica'");
    await tx`
      insert into runner_dispatches (
        id, runner_id, workspace_id, project_id, issue_id,
        requested_by_human_id, agent_id, dispatch_attempt_id, purpose, state, ended_at
      ) values (
        ${dispatchId}, ${runnerRow.id}, ${workspaceId}, ${projectId}, ${issueId},
        ${adminHumanId}, ${defaultAgentId}, ${randomUUID()}, 'review', 'ended', statement_timestamp()
      )
    `;
    await tx`
      insert into runs (id, workspace_id, agent_id, harness, model)
      values (${runId}, ${workspaceId}, ${defaultAgentId}, 'opencode', 'gpt-5')
    `;
    await tx`
      insert into work_sessions (
        id, workspace_id, issue_id, agent_id, run_id, purpose, status, lease_expires_at, ended_at
      ) values (
        ${sessionId}, ${workspaceId}, ${issueId}, ${defaultAgentId}, ${runId},
        'review', 'completed', statement_timestamp() + interval '5 minutes', statement_timestamp()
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
        ${reportId}, ${issueId}, ${dispatchId}, ${sessionId}, ${visitId},
        ${requirementsRevisionId}, 1, 'Title', 'Body', statement_timestamp(),
        ${baseSha}, ${headSha}, 'inspect', 'recommend_approval', 'Reviewed target',
        '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, ${defaultAgentId}, 'Reviewer'
      )
    `;
  });
  return reportId;
}

async function seedOpenReviewDispatch(
  issueId: string,
  runnerId: string,
  state: "pending" | "active" | "uncertain",
) {
  const dispatchId = randomUUID();
  const attemptId = randomUUID();
  if (state === "pending") {
    await database.db.insert(runnerDispatches).values({
      id: dispatchId,
      runnerId,
      workspaceId,
      projectId,
      issueId,
      requestedByHumanId: adminHumanId,
      agentId: defaultAgentId,
      dispatchAttemptId: attemptId,
      purpose: "review",
      state: "pending",
    });
    return { dispatchId, attemptId };
  }
  const runId = randomUUID();
  const sessionId = randomUUID();
  await database.db.insert(runs).values({
    id: runId,
    workspaceId,
    agentId: defaultAgentId,
    harness: "opencode",
    model: "gpt-5",
  });
  await database.db.insert(workSessions).values({
    id: sessionId,
    workspaceId,
    issueId,
    agentId: defaultAgentId,
    runId,
    purpose: "review",
    status: "active",
    leaseExpiresAt: sql`statement_timestamp() + interval '5 minutes'`,
  });
  await database.db.insert(runnerDispatches).values({
    id: dispatchId,
    runnerId,
    workspaceId,
    projectId,
    issueId,
    requestedByHumanId: adminHumanId,
    agentId: defaultAgentId,
    dispatchAttemptId: attemptId,
    purpose: "review",
    state,
    runId,
    workSessionId: sessionId,
    acceptedAt: sql`statement_timestamp()`,
    ...(state === "uncertain"
      ? { disconnectedAt: sql`statement_timestamp()`, needsHumanResolution: true }
      : {}),
  });
  return { dispatchId, attemptId };
}

async function createAndResolve(
  issueId: string,
  runnerId: string,
  credential: string,
  body: Record<string, unknown>,
  resolvedCommit = HEAD_1,
) {
  const res = await request(`/api/issues/${issueId}/fix-commit-preflight`, {
    method: "POST",
    cookie: adminCookie,
    body: { runnerId, ...body },
  });
  expect(res.status).toBe(201);
  const pending = FixCommitPreflight.parse(await res.json());
  const settleRes = await request(
    `/api/runners/${runnerId}/fix-commit-preflights/${pending.id}/result`,
    {
      method: "POST",
      token: credential,
      body: { state: "resolved", resolvedCommit },
    },
  );
  expect(settleRes.status).toBe(200);
  return FixCommitPreflight.parse(await settleRes.json());
}

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18").start();
  database = createDb(pg.getConnectionUri());
  const migrations = new URL("../../../../../db/migrations", import.meta.url).pathname;
  await migrate(database.sql, migrations);
  const log = createLogger("error");
  const baseEnv = {
    DATABASE_URL: pg.getConnectionUri(),
    PUBLIC_URL,
    BOOTSTRAP_SECRET: SECRET,
    LOG_LEVEL: "error",
  };
  // Enabled app has AI review gates explicitly OFF to prove independence from AI review!
  const openConfig = loadConfig({
    ...baseEnv,
    ORRERY_SEND_BACK_REDISPATCH: "true",
    ORRERY_REVIEW_INSPECTION: "false",
    ORRERY_REVIEW_VERIFICATION: "false",
  });
  // Closed app has AI review gates explicitly ON to prove independence from AI review!
  const closedConfig = loadConfig({
    ...baseEnv,
    ORRERY_SEND_BACK_REDISPATCH: "false",
    ORRERY_REVIEW_INSPECTION: "true",
    ORRERY_REVIEW_VERIFICATION: "true",
  });
  app = createApp({
    features: createFeatures(database, openConfig, log),
    publicUrl: PUBLIC_URL,
    log,
  });
  closedApp = createApp({
    features: createFeatures(database, closedConfig, log),
    publicUrl: PUBLIC_URL,
    log,
  });

  const setup = await request("/api/setup/admin", {
    method: "POST",
    body: {
      secret: SECRET,
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    },
  });
  if (setup.status !== 201) throw new Error(`setup failed: ${setup.status}`);
  adminCookie = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
  const [admin] = await database.db
    .select({ id: humans.id })
    .from(humans)
    .where(eq(humans.email, ADMIN_EMAIL));
  adminHumanId = one(admin ? [admin] : []).id;
  await database.db.transaction(async (tx) => {
    const [ws] = await tx
      .insert(workspaces)
      .values({ id: randomUUID(), kind: "shared", name: "Preflight WS" })
      .returning();
    workspaceId = ws!.id;
    await tx.insert(workspaceMemberships).values({
      id: randomUUID(),
      workspaceId,
      humanId: adminHumanId,
      isOwner: true,
    });
  });
  const [proj] = await database.db
    .insert(projects)
    .values({
      id: randomUUID(),
      workspaceId,
      name: "Fix Preflight",
      key: `FIX${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      createdByHumanId: adminHumanId,
    })
    .returning();
  projectId = proj!.id;
  const [agent] = await database.db
    .insert(agents)
    .values({ id: randomUUID(), humanId: adminHumanId, name: "Fix Agent" })
    .returning();
  defaultAgentId = agent!.id;
}, 180_000);

beforeEach(async () => {
  await database.sql`delete from fix_commit_confirmations`;
  await database.sql`delete from fix_commit_preflights`;
});

afterAll(async () => {
  await database?.sql.end();
  await pg?.stop();
});

describe("fix-commit preflight rollout independence (#442/#443)", () => {
  it("stays disabled when AI review gates are ON and works when AI review gates are OFF", async () => {
    const { issue } = await createReviewIssue("gate-independence");
    const { runner, credential } = await enrollRunner(adminCookie, { catalog: capableCatalog });

    const closedStateRes = await closedRequest(`/api/issues/${issue.id}/fix-commit-preflight`, {
      cookie: adminCookie,
    });
    expect(closedStateRes.status).toBe(200);
    const closedState = FixCommitPreflightStateResponse.parse(await closedStateRes.json());
    expect(closedState.enabled).toBe(false);
    expect(closedState.eligibility.eligible).toBe(false);
    expect(closedState.eligibility.reasons.map((r) => r.code)).toContain(
      "send_back_redispatch_unavailable",
    );

    await expectProblem(
      await closedRequest(`/api/issues/${issue.id}/fix-commit-preflight`, {
        method: "POST",
        cookie: adminCookie,
        body: { runnerId: runner.id, target: { kind: "manual", revision: MANUAL } },
      }),
      409,
      "send_back_redispatch_unavailable",
    );

    const openStateRes = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      cookie: adminCookie,
    });
    expect(openStateRes.status).toBe(200);
    const openState = FixCommitPreflightStateResponse.parse(await openStateRes.json());
    expect(openState.enabled).toBe(true);
    expect(openState.eligibility.eligible).toBe(true);
    const runnerOpt = openState.runners.find((r) => r.id === runner.id);
    expect(runnerOpt?.eligible).toBe(true);
    // No false execution advertisement in #443!
    expect(runnerOpt?.executionEligible).toBe(false);
    expect(runnerOpt?.executionReasons.map((r) => r.code)).toContain(
      "pinned_commit_execution_unsupported",
    );

    const settled = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      { target: { kind: "manual", revision: MANUAL } },
      MANUAL,
    );
    expect(settled.state).toBe("resolved");
    expect(settled.resolvedCommit).toBe(MANUAL);
  });
});

describe("single-commit preflight sources and no side effects (#443)", () => {
  it("previews captured handoff, distinct reviewed reports, and manual revision without mutating issue, visit or comments", async () => {
    const { issue, visit, revision } = await createReviewIssue("sources");
    const { runner, credential } = await enrollRunner(adminCookie, { catalog: capableCatalog });
    await seedHandoff(visit.id, BASE, HEAD_1);
    const report1 = await seedReport(issue.id, visit.id, revision.id, HEAD_1);
    const report2 = await seedReport(issue.id, visit.id, revision.id, HEAD_2);

    const commentsBefore = await database.db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issue.id));
    const [issueBefore] = await database.db.select().from(issues).where(eq(issues.id, issue.id));
    const [visitBefore] = await database.db
      .select()
      .from(issueReviewVisits)
      .where(eq(issueReviewVisits.id, visit.id));

    const stateRes = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      cookie: adminCookie,
    });
    expect(stateRes.status).toBe(200);
    const state = FixCommitPreflightStateResponse.parse(await stateRes.json());
    expect(state.candidates.map((c) => c.source)).toEqual(["handoff", "report", "report"]);
    expect(state.candidates.map((c) => c.revision)).toEqual(
      expect.arrayContaining([HEAD_1, HEAD_2]),
    );

    const handoffPf = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      { target: { kind: "handoff" } },
      HEAD_1,
    );
    expect(handoffPf.source).toBe("handoff");
    expect(handoffPf.sourceReportId).toBeNull();

    const report1Pf = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      { target: { kind: "report", reportId: report1 } },
      HEAD_1,
    );
    expect(report1Pf.source).toBe("report");
    expect(report1Pf.sourceReportId).toBe(report1);

    const report2Pf = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      { target: { kind: "report", reportId: report2 } },
      HEAD_2,
    );
    expect(report2Pf.source).toBe("report");
    expect(report2Pf.sourceReportId).toBe(report2);
    expect(report2Pf.resolvedCommit).toBe(HEAD_2);

    const manualPf = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      { target: { kind: "manual", revision: MANUAL } },
      MANUAL,
    );
    expect(manualPf.source).toBe("manual");
    expect(manualPf.sourceReportId).toBeNull();

    const commentsAfter = await database.db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issue.id));
    const [issueAfter] = await database.db.select().from(issues).where(eq(issues.id, issue.id));
    const [visitAfter] = await database.db
      .select()
      .from(issueReviewVisits)
      .where(eq(issueReviewVisits.id, visit.id));

    expect(commentsAfter).toEqual(commentsBefore);
    expect(issueAfter).toEqual(issueBefore);
    expect(visitAfter).toEqual(visitBefore);
  });

  it("refuses older runners without pinnedCommitSupport and enqueues no command", async () => {
    const { issue } = await createReviewIssue("legacy-runner");
    const { runner } = await enrollRunner(adminCookie, { name: "old-runner", catalog: undefined });

    await expectProblem(
      await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
        method: "POST",
        cookie: adminCookie,
        body: { runnerId: runner.id, target: { kind: "manual", revision: MANUAL } },
      }),
      409,
      "pinned_commit_capability_unsupported",
    );
    const cmds = await database.db
      .select({ id: runnerCommands.id })
      .from(runnerCommands)
      .where(eq(runnerCommands.runnerId, runner.id));
    expect(cmds).toEqual([]);
  });

  it("validates harness, model and effort execution options before enqueueing", async () => {
    const { issue } = await createReviewIssue("exec-options");
    const { runner, credential } = await enrollRunner(adminCookie, { catalog: capableCatalog });

    await expectProblem(
      await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
        method: "POST",
        cookie: adminCookie,
        body: {
          runnerId: runner.id,
          target: { kind: "manual", revision: MANUAL },
          execution: { harness: "missing-harness" },
        },
      }),
      409,
      "harness_unavailable",
    );
    await expectProblem(
      await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
        method: "POST",
        cookie: adminCookie,
        body: {
          runnerId: runner.id,
          target: { kind: "manual", revision: MANUAL },
          execution: { harness: "opencode", model: "unknown-model" },
        },
      }),
      409,
      "harness_unavailable",
    );
    await expectProblem(
      await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
        method: "POST",
        cookie: adminCookie,
        body: {
          runnerId: runner.id,
          target: { kind: "manual", revision: MANUAL },
          execution: { harness: "opencode", model: "gpt-5", effort: "turbo" },
        },
      }),
      409,
      "harness_unavailable",
    );

    const cmds = await database.db
      .select({ id: runnerCommands.id })
      .from(runnerCommands)
      .where(eq(runnerCommands.runnerId, runner.id));
    expect(cmds).toEqual([]);

    const settled = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      {
        target: { kind: "manual", revision: MANUAL },
        execution: { harness: "opencode", model: "gpt-5", effort: "high" },
      },
      MANUAL,
    );
    expect(settled).toMatchObject({ harness: "opencode", model: "gpt-5", effort: "high" });
  });
});

describe("confirmation binding, unrelated comments, staleness and triggers (#443)", () => {
  it("keeps a confirmation usable after an unrelated comment and rejects execution validation without execution support", async () => {
    const { issue, visit, revision } = await createReviewIssue("comment-safe");
    const { runner, credential } = await enrollRunner(adminCookie, { catalog: capableCatalog });
    const settled = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      {
        target: { kind: "manual", revision: HEAD_1 },
        execution: { harness: "opencode", model: "gpt-5", effort: "high" },
      },
      HEAD_1,
    );

    // Add an unrelated comment BEFORE confirm.
    const c1 = await request(`/api/issues/${issue.id}/comments`, {
      method: "POST",
      cookie: adminCookie,
      body: { body: "Unrelated note before confirm" },
    });
    expect(c1.status).toBe(201);

    const confirmRes = await request(
      `/api/issues/${issue.id}/fix-commit-preflight/${settled.id}/confirm`,
      {
        method: "POST",
        cookie: adminCookie,
        body: {
          runnerId: runner.id,
          agentId: defaultAgentId,
          reviewVisitId: visit.id,
          requirementsRevisionId: revision.id,
          expectedReviewDispatchId: null,
          expectedReviewAttemptId: null,
          harness: "opencode",
          model: "gpt-5",
          effort: "high",
          resolvedCommit: HEAD_1,
        },
      },
    );
    expect(confirmRes.status).toBe(200);
    const confirmation = FixCommitConfirmation.parse(await confirmRes.json());

    // Add an unrelated comment AFTER confirm.
    const c2 = await request(`/api/issues/${issue.id}/comments`, {
      method: "POST",
      cookie: adminCookie,
      body: { body: "Unrelated note after confirm" },
    });
    expect(c2.status).toBe(201);

    const valid = await database.db.transaction((tx) =>
      validateFixCommitConfirmation(
        tx,
        {
          projectAccessCeiling: async (_t, _w, _h, pids) =>
            new Map(pids.map((pid) => [pid, "manage" as const])),
          projectAccessAtLeast,
        },
        {
          confirmationId: confirmation.id,
          humanId: adminHumanId,
          gateEnabled: true,
          expected: {
            issueId: issue.id,
            runnerId: runner.id,
            agentId: defaultAgentId,
            reviewVisitId: visit.id,
            requirementsRevisionId: revision.id,
            expectedReviewDispatchId: null,
            expectedReviewAttemptId: null,
            harness: "opencode",
            model: "gpt-5",
            effort: "high",
            resolvedCommit: HEAD_1,
          },
        },
      ),
    );
    expect(valid.valid).toBe(true);

    // Requiring execution support fails closed while #447 has not shipped.
    const execCheck = await database.db.transaction((tx) =>
      validateFixCommitConfirmation(
        tx,
        {
          projectAccessCeiling: async (_t, _w, _h, pids) =>
            new Map(pids.map((pid) => [pid, "manage" as const])),
          projectAccessAtLeast,
        },
        {
          confirmationId: confirmation.id,
          humanId: adminHumanId,
          gateEnabled: true,
          requireExecutionSupport: true,
          expected: { issueId: issue.id, runnerId: runner.id },
        },
      ),
    );
    expect(execCheck).toMatchObject({
      valid: false,
      code: "pinned_commit_capability_unsupported",
    });
  });

  it("allows preview/confirm with an open review attempt and invalidates when that attempt changes", async () => {
    const { issue, visit, revision } = await createReviewIssue("open-review-attempt");
    const { runner, credential } = await enrollRunner(adminCookie, { catalog: capableCatalog });
    const attempt = await seedOpenReviewDispatch(issue.id, runner.id, "active");

    // Fencing with runner-facing dispatchAttemptId is accepted via reviewExpectationMatches.
    const fencedMismatch = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      method: "POST",
      cookie: adminCookie,
      body: {
        runnerId: runner.id,
        target: { kind: "manual", revision: HEAD_1 },
        expectedReview: { visitId: visit.id, attemptId: randomUUID(), target: null },
      },
    });
    await expectProblem(fencedMismatch, 409, "fix_commit_confirmation_obsolete");

    const settled = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      {
        target: { kind: "manual", revision: HEAD_1 },
        expectedReview: { visitId: visit.id, attemptId: attempt.attemptId, target: null },
      },
      HEAD_1,
    );
    expect(settled.expectedReviewDispatchId).toBe(attempt.dispatchId);
    expect(settled.expectedReviewAttemptId).toBe(attempt.attemptId);

    const confirmRes = await request(
      `/api/issues/${issue.id}/fix-commit-preflight/${settled.id}/confirm`,
      {
        method: "POST",
        cookie: adminCookie,
        body: {
          runnerId: runner.id,
          agentId: defaultAgentId,
          reviewVisitId: visit.id,
          requirementsRevisionId: revision.id,
          expectedReviewDispatchId: attempt.dispatchId,
          expectedReviewAttemptId: attempt.attemptId,
          resolvedCommit: HEAD_1,
        },
      },
    );
    expect(confirmRes.status).toBe(200);
    const confirmation = FixCommitConfirmation.parse(await confirmRes.json());

    // Review attempt settles -> confirmation becomes obsolete.
    await database.db
      .update(runnerDispatches)
      .set({ state: "ended", endedAt: sql`statement_timestamp()` })
      .where(eq(runnerDispatches.id, attempt.dispatchId));

    const recheck = await database.db.transaction((tx) =>
      validateFixCommitConfirmation(
        tx,
        {
          projectAccessCeiling: async (_t, _w, _h, pids) =>
            new Map(pids.map((pid) => [pid, "manage" as const])),
          projectAccessAtLeast,
        },
        {
          confirmationId: confirmation.id,
          humanId: adminHumanId,
          gateEnabled: true,
          expected: { issueId: issue.id, runnerId: runner.id },
        },
      ),
    );
    expect(recheck).toMatchObject({
      valid: false,
      code: "fix_commit_confirmation_obsolete",
    });

    const stateRes = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      cookie: adminCookie,
    });
    const state = FixCommitPreflightStateResponse.parse(await stateRes.json());
    expect(state.preflights.find((p) => p.id === settled.id)?.confirmation).toBeNull();
  });

  it("blocks uncertain dispatches and invalidates confirmations on requirements edit while allowing fresh preview", async () => {
    const { issue, visit, revision } = await createReviewIssue("requirements-edit");
    const { runner, credential } = await enrollRunner(adminCookie, { catalog: capableCatalog });
    const settled = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      { target: { kind: "manual", revision: HEAD_1 } },
      HEAD_1,
    );

    const patchRes = await request(`/api/issues/${issue.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { body: "Updated requirements" },
    });
    expect(patchRes.status).toBe(200);

    await expectProblem(
      await request(`/api/issues/${issue.id}/fix-commit-preflight/${settled.id}/confirm`, {
        method: "POST",
        cookie: adminCookie,
        body: {
          runnerId: runner.id,
          agentId: defaultAgentId,
          reviewVisitId: visit.id,
          requirementsRevisionId: revision.id,
          expectedReviewDispatchId: null,
          expectedReviewAttemptId: null,
          resolvedCommit: HEAD_1,
        },
      }),
      409,
      "fix_commit_confirmation_obsolete",
    );

    const fresh = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      { target: { kind: "manual", revision: HEAD_2 } },
      HEAD_2,
    );
    expect(fresh.requirementsRevisionId).not.toBe(revision.id);

    await seedOpenReviewDispatch(issue.id, runner.id, "uncertain");
    const stateRes = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      cookie: adminCookie,
    });
    const state = FixCommitPreflightStateResponse.parse(await stateRes.json());
    expect(state.eligibility.reasons.map((r) => r.code)).toContain("uncertain_dispatch");
  });

  it("enforces immutability, binding triggers, idempotent result reporting and conflict", async () => {
    const { issue, visit, revision } = await createReviewIssue("triggers-and-results");
    const { runner, credential } = await enrollRunner(adminCookie, { catalog: capableCatalog });
    const settled = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      { target: { kind: "manual", revision: HEAD_1 } },
      HEAD_1,
    );

    // Repeating same result is idempotent.
    const repeat = await request(
      `/api/runners/${runner.id}/fix-commit-preflights/${settled.id}/result`,
      {
        method: "POST",
        token: credential,
        body: { state: "resolved", resolvedCommit: HEAD_1 },
      },
    );
    expect(repeat.status).toBe(200);

    // Conflicting result is refused.
    await expectProblem(
      await request(`/api/runners/${runner.id}/fix-commit-preflights/${settled.id}/result`, {
        method: "POST",
        token: credential,
        body: { state: "resolved", resolvedCommit: HEAD_2 },
      }),
      409,
      "fix_commit_preflight_conflict",
    );

    // Trigger rejects updating a settled preflight.
    await expect(
      database.sql`
        update fix_commit_preflights set resolved_commit = ${HEAD_2} where id = ${settled.id}
      `,
    ).rejects.toThrow(/fix commit preflight result is immutable/);

    // Trigger rejects inserting confirmation with wrong commit.
    await expect(
      database.sql`
        insert into fix_commit_confirmations (
          id, preflight_id, workspace_id, project_id, issue_id, review_visit_id,
          requirements_revision_id, expected_review_dispatch_id, expected_review_attempt_id,
          runner_id, agent_id, harness, model, effort, confirmed_by_human_id, resolved_commit
        ) values (
          ${randomUUID()}, ${settled.id}, ${workspaceId}, ${projectId}, ${issue.id}, ${visit.id},
          ${revision.id}, null, null, ${runner.id}, ${defaultAgentId}, null, null, null,
          ${adminHumanId}, ${HEAD_2}
        )
      `,
    ).rejects.toThrow(/fix commit confirmation must bind/);

    // Trigger rejects inserting a preflight when the issue is not in Review, even with an open visit.
    await database.sql`update issues set status = 'todo' where id = ${issue.id}`;
    await expect(
      database.sql`
        insert into fix_commit_preflights (
          id, workspace_id, project_id, issue_id, review_visit_id,
          requirements_revision_id, runner_id, agent_id, requested_by_human_id,
          source, state, revision_input
        ) values (
          ${randomUUID()}, ${workspaceId}, ${projectId}, ${issue.id}, ${visit.id},
          ${revision.id}, ${runner.id}, ${defaultAgentId}, ${adminHumanId},
          'manual', 'pending', 'main'
        )
      `,
    ).rejects.toThrow(/active issue in Review/);
    await database.sql`update issues set status = 'review' where id = ${issue.id}`;
  });

  it("refuses a late runner result after command expiry before any human read", async () => {
    const { issue } = await createReviewIssue("late-result-after-expiry");
    const { runner, credential } = await enrollRunner(adminCookie, { catalog: capableCatalog });
    const createRes = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      method: "POST",
      cookie: adminCookie,
      body: { runnerId: runner.id, target: { kind: "manual", revision: HEAD_1 } },
    });
    expect(createRes.status).toBe(201);
    const pending = FixCommitPreflight.parse(await createRes.json());

    await database.db
      .update(runnerCommands)
      .set({
        createdAt: sql`statement_timestamp() - interval '2 hours'`,
        expiresAt: sql`statement_timestamp() - interval '1 hour'`,
      })
      .where(
        and(eq(runnerCommands.runnerId, runner.id), eq(runnerCommands.kind, "resolve_fix_commit")),
      );

    await expectProblem(
      await request(`/api/runners/${runner.id}/fix-commit-preflights/${pending.id}/result`, {
        method: "POST",
        token: credential,
        body: { state: "resolved", resolvedCommit: HEAD_1 },
      }),
      409,
      "fix_commit_preflight_conflict",
    );

    const state = FixCommitPreflightStateResponse.parse(
      await (
        await request(`/api/issues/${issue.id}/fix-commit-preflight`, { cookie: adminCookie })
      ).json(),
    );
    expect(state.preflights.find((p) => p.id === pending.id)).toMatchObject({
      state: "failed",
      failureReason: "command_expired",
    });
  });

  it("checks access boundaries: 404 non-member, 403 non-owner, Read-only refused", async () => {
    const { issue } = await createReviewIssue("access-boundaries");
    const { runner } = await enrollRunner(adminCookie, { catalog: capableCatalog });
    const reader = await createHuman("reader-443@example.com", "read");
    const outsider = await createHuman("outsider-443@example.com", "none");

    await expectProblem(
      await request(`/api/issues/${issue.id}/fix-commit-preflight`, { cookie: outsider.cookie }),
      404,
      "issue_not_found",
    );
    await expectProblem(
      await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
        method: "POST",
        cookie: reader.cookie,
        body: { runnerId: runner.id, target: { kind: "manual", revision: HEAD_1 } },
      }),
      403,
      "runner_forbidden",
    );
    const readerStateRes = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      cookie: reader.cookie,
    });
    expect(readerStateRes.status).toBe(200);
    const readerState = FixCommitPreflightStateResponse.parse(await readerStateRes.json());
    expect(readerState.eligibility.reasons.map((r) => r.code)).toContain("not_contributor");

    // A Read-only member cannot register a runner on the project (404 non-enumeration).
    const [readerAgent] = await database.db
      .insert(agents)
      .values({ id: randomUUID(), humanId: reader.id, name: "Reader Agent" })
      .returning();
    const readerRunnerCred = await (async () => {
      const verifier = randomBytes(24).toString("base64url");
      const codeRes = await request("/api/runners/device-codes", {
        method: "POST",
        body: {
          verifierHash: tokenHash(verifier),
          hostDisplayName: "reader-host",
          platform: "linux-x64",
        },
      });
      const device = DeviceCodeResponse.parse(await codeRes.json());
      expect(
        (
          await request(`/api/runners/device-codes/${device.userCode}/approve`, {
            method: "POST",
            cookie: reader.cookie,
          })
        ).status,
      ).toBe(200);
      const tokenRes = await request("/api/runners/device-codes/token", {
        method: "POST",
        body: { deviceCode: device.deviceCode, verifier },
      });
      return HostCredentialResponse.parse(await tokenRes.json()).credential;
    })();
    expect(
      (
        await request("/api/runners/register", {
          method: "POST",
          token: readerRunnerCred,
          body: {
            workspaceId,
            projectId,
            agentId: readerAgent!.id,
            repoFingerprint: tokenHash(`${fingerprint}:reader`),
            displayName: "reader-runner",
            capabilities: ["coding"],
            maxConcurrency: 1,
            harnessCatalog: capableCatalog,
          },
        })
      ).status,
    ).toBe(404);

    // Lost access: a Contributor registers a runner, verifies a commit, then is downgraded to Read.
    const contrib = await createHuman("contrib-443@example.com", "contribute");
    const [contribAgent] = await database.db
      .insert(agents)
      .values({ id: randomUUID(), humanId: contrib.id, name: "Contrib Agent" })
      .returning();
    const contribRunner = await enrollRunner(contrib.cookie, {
      name: "contrib-runner",
      catalog: capableCatalog,
      agentId: contribAgent!.id,
    });
    const preDowngrade = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      method: "POST",
      cookie: contrib.cookie,
      body: { runnerId: contribRunner.runner.id, target: { kind: "manual", revision: HEAD_1 } },
    });
    expect(preDowngrade.status).toBe(201);
    const pendingPf = FixCommitPreflight.parse(await preDowngrade.json());
    const settledPf = await request(
      `/api/runners/${contribRunner.runner.id}/fix-commit-preflights/${pendingPf.id}/result`,
      {
        method: "POST",
        token: contribRunner.credential,
        body: { state: "resolved", resolvedCommit: HEAD_1 },
      },
    );
    expect(settledPf.status).toBe(200);
    const [issueMeta] = await database.db
      .select({ visitId: issueReviewVisits.id })
      .from(issueReviewVisits)
      .where(
        and(eq(issueReviewVisits.issueId, issue.id), sql`${issueReviewVisits.exitedAt} is null`),
      );
    const confirmedBeforeRes = await request(
      `/api/issues/${issue.id}/fix-commit-preflight/${pendingPf.id}/confirm`,
      {
        method: "POST",
        cookie: contrib.cookie,
        body: {
          runnerId: contribRunner.runner.id,
          agentId: contribAgent!.id,
          reviewVisitId: issueMeta!.visitId,
          requirementsRevisionId: pendingPf.requirementsRevisionId,
          expectedReviewDispatchId: null,
          expectedReviewAttemptId: null,
          resolvedCommit: HEAD_1,
        },
      },
    );
    expect(confirmedBeforeRes.status).toBe(200);
    const confirmedBefore = FixCommitConfirmation.parse(await confirmedBeforeRes.json());
    const stateBeforeDowngrade = FixCommitPreflightStateResponse.parse(
      await (
        await request(`/api/issues/${issue.id}/fix-commit-preflight`, { cookie: contrib.cookie })
      ).json(),
    );
    expect(
      stateBeforeDowngrade.preflights.find((p) => p.id === pendingPf.id)?.confirmation?.id,
    ).toBe(confirmedBefore.id);

    await database.db
      .update(projectAccessGrants)
      .set({ level: "read" })
      .where(
        and(
          eq(projectAccessGrants.projectId, projectId),
          eq(projectAccessGrants.humanId, contrib.id),
        ),
      );
    await expectProblem(
      await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
        method: "POST",
        cookie: contrib.cookie,
        body: { runnerId: contribRunner.runner.id, target: { kind: "manual", revision: HEAD_2 } },
      }),
      403,
      "insufficient_dispatch_access",
    );
    const afterDowngradeState = FixCommitPreflightStateResponse.parse(
      await (
        await request(`/api/issues/${issue.id}/fix-commit-preflight`, { cookie: contrib.cookie })
      ).json(),
    );
    expect(afterDowngradeState.eligibility.reasons.map((r) => r.code)).toContain("not_contributor");
    expect(
      afterDowngradeState.preflights.find((p) => p.id === pendingPf.id)?.confirmation,
    ).toBeNull();
    const revalidatedAfterDowngrade = await database.db.transaction((tx) =>
      validateFixCommitConfirmation(
        tx,
        {
          projectAccessCeiling: async (_t, _w, _h, pids) =>
            new Map(pids.map((pid) => [pid, "read" as const])),
          projectAccessAtLeast,
        },
        {
          confirmationId: confirmedBefore.id,
          humanId: contrib.id,
          gateEnabled: true,
          expected: { issueId: issue.id, runnerId: contribRunner.runner.id },
        },
      ),
    );
    expect(revalidatedAfterDowngrade).toMatchObject({
      valid: false,
      code: "fix_commit_not_eligible",
    });

    // Silence unused-table lints and confirm runner membership intact.
    const [access] = await database.db
      .select()
      .from(projectAccessGrants)
      .where(
        and(
          eq(projectAccessGrants.projectId, projectId),
          eq(projectAccessGrants.humanId, reader.id),
        ),
      );
    expect(access?.level).toBe("read");
    const [wsMember] = await database.db
      .select()
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, workspaceId),
          eq(workspaceMemberships.humanId, reader.id),
        ),
      );
    expect(wsMember).toBeDefined();
    const [agentRow] = await database.db.select().from(agents).where(eq(agents.id, defaultAgentId));
    expect(agentRow).toBeDefined();
    const [projRow] = await database.db.select().from(projects).where(eq(projects.id, projectId));
    expect(projRow).toBeDefined();
  });
});

describe("Spock traces for fix_commit_preflight.spock (#443)", () => {
  const SPEC = "spec/fix_commit_preflight.spock";

  it("matches safe model for unrelated comment preserving confirmation", async () => {
    const { issue, visit, revision } = await createReviewIssue("trace-comment");
    const { runner, credential } = await enrollRunner(adminCookie, { catalog: capableCatalog });
    const trace = createTrace({
      preflight: "NoPreflight",
      confirmation: "NoConfirmation",
      runner_support: "PreflightCapable",
      execution_advertised: false,
      gate_open: true,
      eligible: true,
      binding_matches: true,
      issue_place: "InReview",
      visit_age: "SameVisit",
      requirements_age: "SameRevision",
      attempt_age: "SameAttempt",
      options_age: "SameOptions",
      comment_added: false,
      command_queued: false,
    });

    const createRes = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      method: "POST",
      cookie: adminCookie,
      body: { runnerId: runner.id, target: { kind: "manual", revision: HEAD_1 } },
    });
    expect(createRes.status).toBe(201);
    const pending = FixCommitPreflight.parse(await createRes.json());
    trace.step("request_preview", {
      preflight: "Pending",
      command_queued: true,
    });

    const settleRes = await request(
      `/api/runners/${runner.id}/fix-commit-preflights/${pending.id}/result`,
      {
        method: "POST",
        token: credential,
        body: { state: "resolved", resolvedCommit: HEAD_1 },
      },
    );
    expect(settleRes.status).toBe(200);
    trace.step("settle_resolved", {
      preflight: "Resolved",
      command_queued: false,
    });

    const confirmRes = await request(
      `/api/issues/${issue.id}/fix-commit-preflight/${pending.id}/confirm`,
      {
        method: "POST",
        cookie: adminCookie,
        body: {
          runnerId: runner.id,
          agentId: defaultAgentId,
          reviewVisitId: visit.id,
          requirementsRevisionId: revision.id,
          expectedReviewDispatchId: null,
          expectedReviewAttemptId: null,
          resolvedCommit: HEAD_1,
        },
      },
    );
    expect(confirmRes.status).toBe(200);
    trace.step("confirm", { confirmation: "Confirmed" });

    const commentRes = await request(`/api/issues/${issue.id}/comments`, {
      method: "POST",
      cookie: adminCookie,
      body: { body: "Unrelated comment leaves confirmation valid" },
    });
    expect(commentRes.status).toBe(201);
    const stateRes = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      cookie: adminCookie,
    });
    const state = FixCommitPreflightStateResponse.parse(await stateRes.json());
    expect(state.preflights.find((p) => p.id === pending.id)?.confirmation).not.toBeNull();
    trace.step("add_unrelated_comment", { comment_added: true });

    await expect(trace).toConformTo(SPEC, {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("matches safe model for expired command retry", async () => {
    const { issue } = await createReviewIssue("trace-expiry");
    const { runner } = await enrollRunner(adminCookie, { catalog: capableCatalog });
    const trace = createTrace({
      preflight: "NoPreflight",
      confirmation: "NoConfirmation",
      runner_support: "PreflightCapable",
      execution_advertised: false,
      gate_open: true,
      eligible: true,
      binding_matches: true,
      issue_place: "InReview",
      visit_age: "SameVisit",
      requirements_age: "SameRevision",
      attempt_age: "SameAttempt",
      options_age: "SameOptions",
      comment_added: false,
      command_queued: false,
    });

    const firstRes = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      method: "POST",
      cookie: adminCookie,
      body: { runnerId: runner.id, target: { kind: "manual", revision: HEAD_1 } },
    });
    expect(firstRes.status).toBe(201);
    const first = FixCommitPreflight.parse(await firstRes.json());
    trace.step("request_preview", { preflight: "Pending", command_queued: true });

    await database.db
      .update(runnerCommands)
      .set({
        createdAt: sql`statement_timestamp() - interval '2 hours'`,
        expiresAt: sql`statement_timestamp() - interval '1 hour'`,
      })
      .where(
        and(eq(runnerCommands.runnerId, runner.id), eq(runnerCommands.kind, "resolve_fix_commit")),
      );

    const stateRes = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      cookie: adminCookie,
    });
    const state = FixCommitPreflightStateResponse.parse(await stateRes.json());
    expect(state.preflights.find((p) => p.id === first.id)).toMatchObject({
      state: "failed",
      failureReason: "command_expired",
    });
    trace.step("expire_command", {
      preflight: "Failed",
      confirmation: "NoConfirmation",
      command_queued: false,
    });

    const retryRes = await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
      method: "POST",
      cookie: adminCookie,
      body: { runnerId: runner.id, target: { kind: "manual", revision: HEAD_1 } },
    });
    expect(retryRes.status).toBe(201);
    trace.step("request_preview", { preflight: "Pending", command_queued: true });

    await expect(trace).toConformTo(SPEC, {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("matches safe model for requirements change invalidating confirmation then fresh preview", async () => {
    const { issue, visit, revision } = await createReviewIssue("trace-invalidation");
    const { runner, credential } = await enrollRunner(adminCookie, { catalog: capableCatalog });
    const trace = createTrace({
      preflight: "NoPreflight",
      confirmation: "NoConfirmation",
      runner_support: "PreflightCapable",
      execution_advertised: false,
      gate_open: true,
      eligible: true,
      binding_matches: true,
      issue_place: "InReview",
      visit_age: "SameVisit",
      requirements_age: "SameRevision",
      attempt_age: "SameAttempt",
      options_age: "SameOptions",
      comment_added: false,
      command_queued: false,
    });

    const first = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      { target: { kind: "manual", revision: HEAD_1 } },
      HEAD_1,
    );
    trace.step("request_preview", { preflight: "Pending", command_queued: true });
    trace.step("settle_resolved", { preflight: "Resolved", command_queued: false });

    const confirmFirst = await request(
      `/api/issues/${issue.id}/fix-commit-preflight/${first.id}/confirm`,
      {
        method: "POST",
        cookie: adminCookie,
        body: {
          runnerId: runner.id,
          agentId: defaultAgentId,
          reviewVisitId: visit.id,
          requirementsRevisionId: revision.id,
          expectedReviewDispatchId: null,
          expectedReviewAttemptId: null,
          resolvedCommit: HEAD_1,
        },
      },
    );
    expect(confirmFirst.status).toBe(200);
    trace.step("confirm", { confirmation: "Confirmed" });

    const edited = await request(`/api/issues/${issue.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { body: "Updated body invalidates prior confirmation" },
    });
    expect(edited.status).toBe(200);
    const stateAfterEdit = FixCommitPreflightStateResponse.parse(
      await (
        await request(`/api/issues/${issue.id}/fix-commit-preflight`, { cookie: adminCookie })
      ).json(),
    );
    expect(stateAfterEdit.preflights.find((p) => p.id === first.id)?.confirmation).toBeNull();
    trace.step("change_requirements", {
      requirements_age: "RevisionChanged",
      confirmation: "NoConfirmation",
    });

    const second = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      { target: { kind: "manual", revision: HEAD_2 } },
      HEAD_2,
    );
    trace.step("request_preview", {
      preflight: "Pending",
      requirements_age: "SameRevision",
      command_queued: true,
    });
    trace.step("settle_resolved", { preflight: "Resolved", command_queued: false });

    const confirmSecond = await request(
      `/api/issues/${issue.id}/fix-commit-preflight/${second.id}/confirm`,
      {
        method: "POST",
        cookie: adminCookie,
        body: {
          runnerId: runner.id,
          agentId: defaultAgentId,
          reviewVisitId: visit.id,
          requirementsRevisionId: second.requirementsRevisionId,
          expectedReviewDispatchId: null,
          expectedReviewAttemptId: null,
          resolvedCommit: HEAD_2,
        },
      },
    );
    expect(confirmSecond.status).toBe(200);
    trace.step("confirm", { confirmation: "Confirmed" });

    await expect(trace).toConformTo(SPEC, {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("matches safe model for review attempt change invalidating confirmation", async () => {
    const { issue, visit, revision } = await createReviewIssue("trace-attempt-change");
    const { runner, credential } = await enrollRunner(adminCookie, { catalog: capableCatalog });
    const trace = createTrace({
      preflight: "NoPreflight",
      confirmation: "NoConfirmation",
      runner_support: "PreflightCapable",
      execution_advertised: false,
      gate_open: true,
      eligible: true,
      binding_matches: true,
      issue_place: "InReview",
      visit_age: "SameVisit",
      requirements_age: "SameRevision",
      attempt_age: "SameAttempt",
      options_age: "SameOptions",
      comment_added: false,
      command_queued: false,
    });

    const first = await createAndResolve(
      issue.id,
      runner.id,
      credential,
      { target: { kind: "manual", revision: HEAD_1 } },
      HEAD_1,
    );
    trace.step("request_preview", { preflight: "Pending", command_queued: true });
    trace.step("settle_resolved", { preflight: "Resolved", command_queued: false });

    const confirmed = await request(
      `/api/issues/${issue.id}/fix-commit-preflight/${first.id}/confirm`,
      {
        method: "POST",
        cookie: adminCookie,
        body: {
          runnerId: runner.id,
          agentId: defaultAgentId,
          reviewVisitId: visit.id,
          requirementsRevisionId: revision.id,
          expectedReviewDispatchId: null,
          expectedReviewAttemptId: null,
          resolvedCommit: HEAD_1,
        },
      },
    );
    expect(confirmed.status).toBe(200);
    trace.step("confirm", { confirmation: "Confirmed" });

    await seedOpenReviewDispatch(issue.id, runner.id, "pending");
    const stateAfterAttempt = FixCommitPreflightStateResponse.parse(
      await (
        await request(`/api/issues/${issue.id}/fix-commit-preflight`, { cookie: adminCookie })
      ).json(),
    );
    expect(stateAfterAttempt.preflights.find((p) => p.id === first.id)?.confirmation).toBeNull();
    trace.step("change_review_attempt", {
      attempt_age: "AttemptChanged",
      confirmation: "NoConfirmation",
    });

    await expect(trace).toConformTo(SPEC, {
      model: "safe",
      requireAllFields: true,
    });
  });
});
