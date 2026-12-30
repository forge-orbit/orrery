/**
 * #445: queue one fix from an idle Review visit through the authenticated
 * human HTTP action, against real Postgres and the real host protocol.
 *
 * The #443 baseline only exposes preflight on the production CLI. The
 * controlled host here speaks the authenticated host protocol (device enroll,
 * register, catalog publish, command poll) to advertise pinned-commit
 * execution support; the server still refuses runners that do not advertise
 * it and never auto-accepts the queued fix in these tests.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  AutoClaimResponse,
  DeviceCodeResponse,
  FixCommitConfirmation,
  FixCommitPreflight,
  FixCommitPreflightStateResponse,
  HostCredentialResponse,
  Issue,
  IssuesResponse,
  Problem,
  QueueFixResult,
  Runner,
  RunnerCommandsResponse,
  type HarnessCatalog,
  type ProjectAccessLevel,
} from "@orrery/contract";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import {
  agents,
  browserSessions,
  dispatchTokens,
  fixCommitConfirmations,
  fixDispatchLinks,
  fixQueueOperations,
  humans,
  issueComments,
  issueRequirementsRevisions,
  issueReviewHandoffs,
  issueReviewVisits,
  issues,
  notifications,
  projectAccessGrants,
  projectActivity,
  projects,
  reviewReports,
  runnerCommands,
  runnerDispatches,
  runners,
  runs,
  webhookDeliveries,
  webhooks,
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

const SECRET = "send-back-redispatch-test-bootstrap-secret-12345";
const ADMIN_EMAIL = "redispatch-admin@example.com";
const ADMIN_PASSWORD = "redispatch-admin-password";
const PUBLIC_URL = "http://orrery.test";

const BASE = "a".repeat(40);
const HEAD_1 = "b".repeat(40);
const HEAD_2 = "c".repeat(40);
const NOW = "2026-12-29T00:00:00.000Z";
const HARNESS = "opencode";
const MODEL = "gpt-5";
const EFFORT = "high";

const capableCatalog: HarnessCatalog = {
  harnesses: [
    {
      id: HARNESS,
      displayName: "OpenCode",
      defaultModel: MODEL,
      models: [
        {
          id: MODEL,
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
    execution: { version: 1, supported: true },
  },
};

const preflightOnlyCatalog: HarnessCatalog = {
  ...capableCatalog,
  pinnedCommitSupport: {
    version: 1,
    preflight: { version: 1, supported: true },
    execution: {
      version: 1,
      supported: false,
      reason: "Pinned-commit execution is not implemented on this runner.",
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

async function createHuman(
  label: string,
  opts: { role?: ProjectAccessLevel | "none"; handle?: string } = {},
) {
  const id = randomUUID();
  const suffix = id.replaceAll("-", "").slice(0, 8);
  const normalized = label.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");
  const handle = opts.handle ?? `${normalized}-${suffix}`;
  await database.db.insert(humans).values({
    id,
    email: `${normalized}-${suffix}@example.com`,
    handle,
    displayName: label,
    passwordHash: tokenHash(`password-${id}`),
    emailVerifiedAt: sql`statement_timestamp()`,
  });
  await database.db.insert(workspaceMemberships).values({
    id: randomUUID(),
    workspaceId,
    humanId: id,
    isOwner: false,
  });
  const role = opts.role ?? "contribute";
  if (role !== "none") {
    await database.db.insert(projectAccessGrants).values({
      id: randomUUID(),
      projectId,
      humanId: id,
      level: role,
      grantedByHumanId: adminHumanId,
    });
  }
  const token = randomBytes(24).toString("base64url");
  await database.db.insert(browserSessions).values({
    id: randomUUID(),
    humanId: id,
    tokenHash: tokenHash(token),
    createdAt: sql`statement_timestamp()`,
    expiresAt: sql`statement_timestamp() + interval '1 day'`,
  });
  return { id, handle, cookie: `orrery_session=${token}` };
}

async function setProjectGrant(humanId: string, level: ProjectAccessLevel | null) {
  if (level === null) {
    await database.db
      .delete(projectAccessGrants)
      .where(
        and(eq(projectAccessGrants.projectId, projectId), eq(projectAccessGrants.humanId, humanId)),
      );
    return;
  }
  await database.db
    .insert(projectAccessGrants)
    .values({
      id: randomUUID(),
      projectId,
      humanId,
      level,
      grantedByHumanId: adminHumanId,
    })
    .onConflictDoUpdate({
      target: [projectAccessGrants.projectId, projectAccessGrants.humanId],
      set: { level },
    });
}

async function createAgentForHuman(humanId: string, name = "Controlled Agent") {
  const [agent] = await database.db
    .insert(agents)
    .values({ id: randomUUID(), humanId, name })
    .returning();
  return one(agent ? [agent] : []);
}

async function publishExecutionCatalog(runner: Runner, credential: string) {
  const catalogRes = await request(`/api/runners/${runner.id}/catalog`, {
    method: "PUT",
    token: credential,
    body: capableCatalog,
  });
  expect(catalogRes.status).toBe(200);
  return Runner.parse(await catalogRes.json());
}

async function enrollRunner(
  cookie: string,
  opts: {
    name?: string;
    agentId?: string;
    catalog?: HarnessCatalog;
    capable?: boolean;
    maxConcurrency?: number;
  } = {},
) {
  const verifier = randomBytes(24).toString("base64url");
  const codeRes = await request("/api/runners/device-codes", {
    method: "POST",
    body: {
      verifierHash: tokenHash(verifier),
      hostDisplayName: opts.name ?? "controlled-host",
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
  const credential = HostCredentialResponse.parse(await tokenRes.json()).credential;
  const regRes = await request("/api/runners/register", {
    method: "POST",
    token: credential,
    body: {
      workspaceId,
      projectId,
      agentId: opts.agentId ?? defaultAgentId,
      repoFingerprint: tokenHash(`repo:${randomUUID()}`),
      displayName: opts.name ?? "controlled-host",
      capabilities: ["coding"],
      maxConcurrency: opts.maxConcurrency ?? 2,
      harnessCatalog: opts.catalog ?? preflightOnlyCatalog,
    },
  });
  expect(regRes.status).toBe(201);
  const runner = Runner.parse(await regRes.json());
  const publish =
    opts.capable === true ||
    (opts.catalog ?? preflightOnlyCatalog).pinnedCommitSupport?.execution.supported === true;
  if (!publish) return { runner, credential };
  // Publish execution support through the authenticated host catalog route.
  return { runner: await publishExecutionCatalog(runner, credential), credential };
}

async function createIssueInReview(
  title: string,
  opts: { assigneeHumanId?: string | null; body?: string; cookie?: string } = {},
) {
  const created = await request(`/api/projects/${projectId}/issues`, {
    method: "POST",
    cookie: opts.cookie ?? adminCookie,
    body: {
      title,
      body: opts.body ?? "Initial requirements",
      ...(opts.assigneeHumanId === undefined ? {} : { assigneeHumanId: opts.assigneeHumanId }),
    },
  });
  expect(created.status).toBe(201);
  const issue = Issue.parse(await created.json());
  const moved = await request(`/api/issues/${issue.id}`, {
    method: "PATCH",
    cookie: opts.cookie ?? adminCookie,
    body: { status: "review" },
  });
  expect(moved.status).toBe(200);
  const [visit] = await database.db
    .select()
    .from(issueReviewVisits)
    .where(
      and(eq(issueReviewVisits.issueId, issue.id), sql`${issueReviewVisits.exitedAt} is null`),
    );
  const [revision] = await database.db
    .select()
    .from(issueRequirementsRevisions)
    .where(eq(issueRequirementsRevisions.issueId, issue.id))
    .orderBy(desc(issueRequirementsRevisions.revision))
    .limit(1);
  return {
    issue,
    visit: one(visit ? [visit] : []),
    revision: one(revision ? [revision] : []),
  };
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
  const runnerRow = one(await database.db.select().from(runners).limit(1));
  const dispatchId = randomUUID();
  const sessionId = randomUUID();
  const runId = randomUUID();
  const reportId = randomUUID();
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
    return { dispatchId, attemptId, sessionId: null };
  }
  const runId = randomUUID();
  const sessionId = randomUUID();
  await database.db.insert(runs).values({
    id: runId,
    workspaceId,
    agentId: defaultAgentId,
    harness: HARNESS,
    model: MODEL,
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
  return { dispatchId, attemptId, sessionId };
}

async function confirmFix(input: {
  issueId: string;
  visitId: string;
  cookie?: string;
  runnerId: string;
  credential: string;
  target: Record<string, unknown>;
  resolvedCommit: string;
  execution?: { harness?: string; model?: string; effort?: string };
}) {
  const createBody: Record<string, unknown> = {
    runnerId: input.runnerId,
    target: input.target,
    ...(input.execution === undefined ? {} : { execution: input.execution }),
  };
  const createRes = await request(`/api/issues/${input.issueId}/fix-commit-preflight`, {
    method: "POST",
    cookie: input.cookie ?? adminCookie,
    body: createBody,
  });
  if (createRes.status !== 201) {
    throw new Error(
      `preflight create failed ${createRes.status}: ${JSON.stringify(await createRes.json())}`,
    );
  }
  const pending = FixCommitPreflight.parse(await createRes.json());
  const settleRes = await request(
    `/api/runners/${input.runnerId}/fix-commit-preflights/${pending.id}/result`,
    {
      method: "POST",
      token: input.credential,
      body: { state: "resolved", resolvedCommit: input.resolvedCommit },
    },
  );
  if (settleRes.status !== 200) {
    throw new Error(`preflight settle failed ${settleRes.status}`);
  }
  const confirmRes = await request(
    `/api/issues/${input.issueId}/fix-commit-preflight/${pending.id}/confirm`,
    {
      method: "POST",
      cookie: input.cookie ?? adminCookie,
      body: {
        runnerId: input.runnerId,
        agentId: pending.agentId,
        reviewVisitId: input.visitId,
        requirementsRevisionId: pending.requirementsRevisionId,
        expectedReviewDispatchId: pending.expectedReviewDispatchId,
        expectedReviewAttemptId: pending.expectedReviewAttemptId,
        resolvedCommit: input.resolvedCommit,
        ...(input.execution === undefined
          ? {}
          : {
              harness: input.execution.harness ?? null,
              model: input.execution.model ?? null,
              effort: input.execution.effort ?? null,
            }),
      },
    },
  );
  if (confirmRes.status !== 200) {
    throw new Error(
      `preflight confirm failed ${confirmRes.status}: ${JSON.stringify(await confirmRes.json())}`,
    );
  }
  return FixCommitConfirmation.parse(await confirmRes.json());
}

async function queueFix(
  issueId: string,
  cookie: string,
  input: {
    confirmationId: string;
    body?: string;
    prompt?: string;
    operationId?: string;
  },
) {
  return request(`/api/issues/${issueId}/send-back-and-redispatch`, {
    method: "POST",
    cookie,
    body: {
      operationId: input.operationId ?? randomUUID(),
      confirmationId: input.confirmationId,
      body: input.body ?? "Please fix the reviewed findings.",
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    },
  });
}

async function raceQueueFixPairWithHeldIssueLock(
  issueId: string,
  firstCall: () => Promise<Response>,
  secondCall: () => Promise<Response>,
) {
  let releaseHolder!: () => void;
  const release = new Promise<void>((resolve) => {
    releaseHolder = resolve;
  });
  let holderLocked!: () => void;
  const locked = new Promise<void>((resolve) => {
    holderLocked = resolve;
  });
  const holder = database.sql.begin(async (tx) => {
    await tx`select id from issues where id = ${issueId} for update`;
    holderLocked();
    await release;
  });
  try {
    await locked;
    const first = firstCall();
    const second = secondCall();
    const deadline = Date.now() + 5000;
    for (;;) {
      const [waiting] = await database.sql<{ count: number }[]>`
        select count(*)::int as count from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `;
      if ((waiting?.count ?? 0) >= 2) break;
      if (Date.now() >= deadline)
        throw new Error("timed out waiting for two queue-fix lock waiters");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    releaseHolder();
    const [firstResult, secondResult] = await Promise.all([first, second, holder]);
    return [firstResult, secondResult] as const;
  } finally {
    releaseHolder();
    await holder.catch(() => {});
  }
}

async function countsForIssue(issueId: string) {
  const count = async (
    table:
      | typeof issueComments
      | typeof runnerDispatches
      | typeof fixQueueOperations
      | typeof fixDispatchLinks
      | typeof projectActivity
      | typeof notifications,
  ) =>
    (
      await database.db
        .select({ id: sql<string>`count(*)::text` })
        .from(table)
        .where(eq(table.issueId, issueId))
    )[0]?.id;
  const dispatches = await database.db
    .select({ id: runnerDispatches.id })
    .from(runnerDispatches)
    .where(eq(runnerDispatches.issueId, issueId));
  const commands =
    dispatches.length === 0
      ? 0
      : (
          await database.db
            .select({ id: runnerCommands.id })
            .from(runnerCommands)
            .where(
              inArray(
                runnerCommands.dispatchId,
                dispatches.map((row) => row.id),
              ),
            )
        ).length;
  const activityCount = (
    await database.db
      .select({ id: projectActivity.id })
      .from(projectActivity)
      .where(eq(projectActivity.issueId, issueId))
  ).length;
  const deliveries =
    activityCount === 0
      ? 0
      : (
          await database.db
            .select({ id: webhookDeliveries.id })
            .from(webhookDeliveries)
            .where(
              inArray(
                webhookDeliveries.activityId,
                (
                  await database.db
                    .select({ id: projectActivity.id })
                    .from(projectActivity)
                    .where(eq(projectActivity.issueId, issueId))
                ).map((row) => row.id),
              ),
            )
        ).length;
  return {
    comments: Number(await count(issueComments)),
    dispatches: Number(await count(runnerDispatches)),
    operations: Number(await count(fixQueueOperations)),
    links: Number(await count(fixDispatchLinks)),
    activities: Number(await count(projectActivity)),
    notifications: Number(await count(notifications)),
    commands,
    deliveries,
  };
}

async function insertWebhook(createdBy = adminHumanId) {
  const id = randomUUID();
  await database.db.insert(webhooks).values({
    id,
    workspaceId,
    url: "https://example.com/hook",
    secretEncrypted: "encrypted-secret",
    allProjects: true,
    allEvents: true,
    createdByHumanId: createdBy,
    updatedByHumanId: createdBy,
  });
  return id;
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
  const openConfig = loadConfig({
    ...baseEnv,
    ORRERY_SEND_BACK_REDISPATCH: "true",
    ORRERY_REVIEW_INSPECTION: "false",
    ORRERY_REVIEW_VERIFICATION: "false",
  });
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
    body: { secret: SECRET, email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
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
      .values({ id: randomUUID(), kind: "shared", name: "Redispatch WS" })
      .returning();
    workspaceId = ws!.id;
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
      name: "Redispatch",
      key: `RDP${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      createdByHumanId: adminHumanId,
    })
    .returning();
  projectId = project!.id;
  const [agent] = await database.db
    .insert(agents)
    .values({ id: randomUUID(), humanId: adminHumanId, name: "Redispatch Agent" })
    .returning();
  defaultAgentId = agent!.id;
}, 180_000);

afterEach(async () => {
  if (database === undefined) return;
  await database.db.delete(webhookDeliveries);
  await database.db.delete(webhooks);
});

afterAll(async () => {
  await database?.sql.end();
  await pg?.stop();
});

describe("queue one fix from an idle Review (#445)", { timeout: 180_000 }, () => {
  it("queues atomically at the confirmed commit with full feedback, separate instructions, side effects, reservation and idempotent replay", async () => {
    const mentioned = await createHuman("Mentioned Teammate", { role: "read" });
    const { issue, visit } = await createIssueInReview("queue-success", {
      assigneeHumanId: adminHumanId,
    });
    const { runner, credential } = await enrollRunner(adminCookie, {
      name: "controlled-capable",
      capable: true,
    });
    const confirmation = await confirmFix({
      issueId: issue.id,
      visitId: visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
      execution: { harness: HARNESS, model: MODEL, effort: EFFORT },
    });

    // Unrelated discussion does not invalidate the verified selection.
    const unrelated = await request(`/api/issues/${issue.id}/comments`, {
      method: "POST",
      cookie: adminCookie,
      body: { body: "Unrelated question while reviewing." },
    });
    expect(unrelated.status).toBe(201);
    await insertWebhook();

    const feedback = `Please fix the findings @${mentioned.handle} ${"f".repeat(20_000)}`.slice(
      0,
      20_000,
    );
    const instructions = "i".repeat(16_000);
    expect(feedback).toHaveLength(20_000);
    expect(instructions).toHaveLength(16_000);
    const operationId = `op-${randomUUID()}`;
    const res = await queueFix(issue.id, adminCookie, {
      confirmationId: confirmation.id,
      body: feedback,
      prompt: instructions,
      operationId,
    });
    expect(res.status).toBe(201);
    const queued = QueueFixResult.parse(await res.json());
    expect(queued).toMatchObject({
      outcome: "queued",
      issueId: issue.id,
      confirmationId: confirmation.id,
      dispatch: {
        runnerId: runner.id,
        agentId: defaultAgentId,
        state: "pending",
        purpose: "implementation",
        harness: HARNESS,
        model: MODEL,
        effort: EFFORT,
        startCommit: HEAD_1,
        originalBaseCommit: null,
      },
    });
    expect(JSON.stringify(queued)).not.toMatch(/orr_dt_|orr_rh_|token/i);
    expect(
      await database.db
        .select()
        .from(dispatchTokens)
        .where(eq(dispatchTokens.dispatchId, queued.dispatch.id)),
    ).toEqual([]);

    const [storedIssue] = await database.db.select().from(issues).where(eq(issues.id, issue.id));
    expect(storedIssue).toMatchObject({
      status: "todo",
      closedAt: null,
      assigneeHumanId: adminHumanId,
      updatedByHumanId: adminHumanId,
    });
    const [closedVisit] = await database.db
      .select()
      .from(issueReviewVisits)
      .where(eq(issueReviewVisits.id, visit.id));
    expect(closedVisit?.exitedAt).not.toBeNull();
    expect(closedVisit?.exitReason).toBe("sent_back");

    const comments = await database.db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issue.id));
    expect(comments).toHaveLength(2);
    const feedbackComment = one(comments.filter((comment) => comment.id === queued.commentId));
    expect(feedbackComment).toMatchObject({
      body: feedback,
      createdByHumanId: adminHumanId,
      createdByAgentId: null,
      issueId: issue.id,
    });

    const [dispatch] = await database.db
      .select()
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, queued.dispatch.id));
    expect(dispatch).toMatchObject({
      state: "pending",
      purpose: "implementation",
      issueId: issue.id,
      runnerId: runner.id,
      agentId: defaultAgentId,
      requestedByHumanId: adminHumanId,
      prompt: instructions,
      harness: HARNESS,
      model: MODEL,
      effort: EFFORT,
      runId: null,
      workSessionId: null,
      acceptedAt: null,
    });
    expect(dispatch?.prompt).not.toContain(feedback);
    const [link] = await database.db
      .select()
      .from(fixDispatchLinks)
      .where(eq(fixDispatchLinks.dispatchId, queued.dispatch.id));
    expect(link).toMatchObject({
      confirmationId: confirmation.id,
      commentId: queued.commentId,
      startCommit: HEAD_1,
      originalBaseCommit: null,
      issueId: issue.id,
    });
    expect(
      await database.db.select().from(workSessions).where(eq(workSessions.issueId, issue.id)),
    ).toEqual([]);

    // Polling the authenticated outbox returns the non-secret fix payload
    // without accepting the Dispatch.
    const pollRes = await request(`/api/runners/${runner.id}/commands?afterSeq=0`, {
      token: credential,
    });
    expect(pollRes.status).toBe(200);
    const commands = RunnerCommandsResponse.parse(await pollRes.json()).commands;
    const dispatchCommand = commands.find(
      (command) => command.kind === "dispatch" && command.dispatchId === queued.dispatch.id,
    );
    expect(dispatchCommand).toBeDefined();
    const dispatchPayload =
      dispatchCommand?.kind === "dispatch" ? dispatchCommand.payload : undefined;
    expect(dispatchPayload).toBeDefined();
    if (dispatchPayload === undefined) throw new Error("expected a dispatch command payload");
    expect(dispatchPayload.feedback).toBe(feedback);
    expect(dispatchPayload.prompt).toBe(instructions);
    expect(dispatchPayload.feedback).not.toBe(dispatchPayload.prompt);
    expect(dispatchPayload.fix).toEqual({
      commentId: queued.commentId,
      confirmationId: confirmation.id,
      startCommit: HEAD_1,
      originalBaseCommit: null,
    });
    expect(dispatchPayload.purpose).toBe("implementation");

    const activities = await database.db
      .select()
      .from(projectActivity)
      .where(eq(projectActivity.issueId, issue.id));
    expect(activities.filter((activity) => activity.type === "issue_commented")).toHaveLength(2);
    const edited = activities.filter(
      (activity) =>
        activity.type === "issue_edited" &&
        JSON.stringify(activity.detail).includes('"from":"review"'),
    );
    expect(edited).toHaveLength(1);
    expect(edited[0]).toMatchObject({
      actorHumanId: adminHumanId,
      detail: {
        kind: "issue_edited",
        changes: [{ kind: "status", from: "review", to: "todo" }],
      },
    });
    const notes = await database.db
      .select()
      .from(notifications)
      .where(eq(notifications.issueId, issue.id));
    expect(notes).toEqual([
      expect.objectContaining({ humanId: mentioned.id, kind: "issue_mentioned" }),
    ]);
    const activityIds = activities.map((activity) => activity.id);
    const deliveries = await database.db
      .select()
      .from(webhookDeliveries)
      .where(inArray(webhookDeliveries.activityId, activityIds));
    expect(
      deliveries.map((delivery) => delivery.event).toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["issue_commented", "issue_edited"].toSorted((a, b) => a.localeCompare(b)));

    // Pending fix reservation hides the issue from ready work and another
    // Runner's auto-claim, while pickup was never accepted here.
    const readyRes = await request(`/api/projects/${projectId}/ready-work`, {
      cookie: adminCookie,
    });
    expect(readyRes.status).toBe(200);
    const readyIssues = IssuesResponse.parse(await readyRes.json());
    expect(readyIssues.map((item) => item.id)).not.toContain(issue.id);
    const second = await enrollRunner(adminCookie, {
      name: "second-idle-runner",
      capable: true,
    });
    const autoClaimRes = await request(`/api/runners/${second.runner.id}/auto-claim`, {
      method: "POST",
      token: second.credential,
      body: { filter: "all" },
    });
    expect(autoClaimRes.status).toBe(200);
    expect(AutoClaimResponse.parse(await autoClaimRes.json()).dispatch).toBeNull();

    // Lost-response replay returns the exact original result with no duplicate
    // comment, dispatch, command, activity, notification or webhook delivery.
    const beforeReplay = await countsForIssue(issue.id);
    const replayRes = await queueFix(issue.id, adminCookie, {
      confirmationId: confirmation.id,
      body: feedback,
      prompt: instructions,
      operationId,
    });
    expect(replayRes.status).toBe(201);
    expect(QueueFixResult.parse(await replayRes.json())).toEqual(queued);
    expect(await countsForIssue(issue.id)).toEqual(beforeReplay);
    await expectProblem(
      await closedRequest(`/api/issues/${issue.id}/send-back-and-redispatch`, {
        method: "POST",
        cookie: adminCookie,
        body: {
          operationId,
          confirmationId: confirmation.id,
          body: feedback,
          prompt: instructions,
        },
      }),
      409,
      "send_back_redispatch_unavailable",
    );
    expect(await countsForIssue(issue.id)).toEqual(beforeReplay);
    expect(beforeReplay).toEqual({
      comments: 2,
      dispatches: 1,
      operations: 1,
      links: 1,
      activities: 5,
      notifications: 1,
      commands: 1,
      deliveries: 2,
    });

    await expectProblem(
      await queueFix(issue.id, adminCookie, {
        confirmationId: confirmation.id,
        body: `${feedback.slice(0, 19_999)}!`,
        prompt: instructions,
        operationId,
      }),
      409,
      "fix_queue_operation_conflict",
    );
    await expectProblem(
      await queueFix(issue.id, adminCookie, {
        confirmationId: confirmation.id,
        body: feedback,
        prompt: `${instructions.slice(0, 15_999)}!`,
        operationId,
      }),
      409,
      "fix_queue_operation_conflict",
    );
    expect(await countsForIssue(issue.id)).toEqual(beforeReplay);
  });

  it("links the original comparison base from reports and handoffs and preserves completed reports", async () => {
    const { runner, credential } = await enrollRunner(adminCookie, {
      name: "base-runner",
      capable: true,
      maxConcurrency: 4,
    });

    const reportIssue = await createIssueInReview("queue-from-report");
    const reportId = await seedReport(
      reportIssue.issue.id,
      reportIssue.visit.id,
      reportIssue.revision.id,
      HEAD_1,
      BASE,
    );
    const reportConfirmation = await confirmFix({
      issueId: reportIssue.issue.id,
      visitId: reportIssue.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "report", reportId },
      resolvedCommit: HEAD_1,
    });
    const reportRes = await queueFix(reportIssue.issue.id, adminCookie, {
      confirmationId: reportConfirmation.id,
      body: "Apply the report findings.",
    });
    expect(reportRes.status).toBe(201);
    const reportQueued = QueueFixResult.parse(await reportRes.json());
    expect(reportQueued.dispatch).toMatchObject({
      startCommit: HEAD_1,
      originalBaseCommit: BASE,
    });
    const [reportLink] = await database.db
      .select()
      .from(fixDispatchLinks)
      .where(eq(fixDispatchLinks.dispatchId, reportQueued.dispatch.id));
    expect(reportLink).toMatchObject({ startCommit: HEAD_1, originalBaseCommit: BASE });
    expect(
      await database.db
        .select()
        .from(reviewReports)
        .where(eq(reviewReports.issueId, reportIssue.issue.id)),
    ).toHaveLength(1);

    // A manual selection of the exact commit a report already compared also
    // carries that report's base without inferring one when ambiguous.
    const manualIssue = await createIssueInReview("queue-manual-with-report");
    const manualReportId = await seedReport(
      manualIssue.issue.id,
      manualIssue.visit.id,
      manualIssue.revision.id,
      HEAD_1,
      BASE,
    );
    expect(manualReportId).toBeTruthy();
    const manualConfirmation = await confirmFix({
      issueId: manualIssue.issue.id,
      visitId: manualIssue.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const manualRes = await queueFix(manualIssue.issue.id, adminCookie, {
      confirmationId: manualConfirmation.id,
      body: "Manual selection still knows the compared base.",
    });
    expect(manualRes.status).toBe(201);
    expect(QueueFixResult.parse(await manualRes.json()).dispatch).toMatchObject({
      startCommit: HEAD_1,
      originalBaseCommit: BASE,
    });

    const ambiguousIssue = await createIssueInReview("queue-manual-ambiguous-base");
    await seedReport(
      ambiguousIssue.issue.id,
      ambiguousIssue.visit.id,
      ambiguousIssue.revision.id,
      HEAD_1,
      BASE,
    );
    await seedReport(
      ambiguousIssue.issue.id,
      ambiguousIssue.visit.id,
      ambiguousIssue.revision.id,
      HEAD_1,
      "e".repeat(40),
    );
    const ambiguousConfirmation = await confirmFix({
      issueId: ambiguousIssue.issue.id,
      visitId: ambiguousIssue.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const ambiguousRes = await queueFix(ambiguousIssue.issue.id, adminCookie, {
      confirmationId: ambiguousConfirmation.id,
      body: "Ambiguous reports keep the base unset.",
    });
    expect(ambiguousRes.status).toBe(201);
    expect(QueueFixResult.parse(await ambiguousRes.json()).dispatch).toMatchObject({
      startCommit: HEAD_1,
      originalBaseCommit: null,
    });

    const handoffIssue = await createIssueInReview("queue-from-handoff");
    await seedHandoff(handoffIssue.visit.id, BASE, HEAD_2, "feat/handoff");
    const handoffConfirmation = await confirmFix({
      issueId: handoffIssue.issue.id,
      visitId: handoffIssue.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "handoff" },
      resolvedCommit: HEAD_2,
    });
    const handoffRes = await queueFix(handoffIssue.issue.id, adminCookie, {
      confirmationId: handoffConfirmation.id,
      body: "Continue from the captured handoff.",
    });
    expect(handoffRes.status).toBe(201);
    const handoffQueued = QueueFixResult.parse(await handoffRes.json());
    expect(handoffQueued.dispatch).toMatchObject({
      startCommit: HEAD_2,
      originalBaseCommit: BASE,
    });
  });

  it("keeps ordinary Send back working without a runner or confirmation", async () => {
    const { issue } = await createIssueInReview("ordinary-send-back");
    const res = await request(`/api/issues/${issue.id}/send-back`, {
      method: "POST",
      cookie: adminCookie,
      body: { body: "Plain ordinary send back." },
    });
    expect(res.status).toBe(200);
    expect(Issue.parse(await res.json()).status).toBe("todo");
    const counts = await countsForIssue(issue.id);
    expect(counts).toMatchObject({ comments: 1, dispatches: 0, operations: 0, links: 0 });
  });

  it("keeps the rollout gate closed and rejects ineligible callers, unsupported runners, open reviews and stale or invalid confirmations without partial writes", async () => {
    const reader = await createHuman("Read Only", { role: "read" });
    const contributor = await createHuman("Contributor", { role: "contribute" });
    const outsider = await createHuman("Outsider", { role: "none" });
    const { issue, visit } = await createIssueInReview("queue-rejections");
    const { runner, credential } = await enrollRunner(adminCookie, {
      name: "reject-resistant",
      capable: true,
    });
    const confirmation = await confirmFix({
      issueId: issue.id,
      visitId: visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const baseline = await countsForIssue(issue.id);

    await expectProblem(
      await closedRequest(`/api/issues/${issue.id}/send-back-and-redispatch`, {
        method: "POST",
        cookie: adminCookie,
        body: { operationId: randomUUID(), confirmationId: confirmation.id, body: "Closed." },
      }),
      409,
      "send_back_redispatch_unavailable",
    );
    await expectProblem(
      await queueFix(issue.id, reader.cookie, { confirmationId: confirmation.id }),
      403,
      "insufficient_dispatch_access",
    );
    await expectProblem(
      await queueFix(issue.id, outsider.cookie, { confirmationId: confirmation.id }),
      404,
      "issue_not_found",
    );
    await expectProblem(
      await request(`/api/issues/${issue.id}/send-back-and-redispatch`, {
        method: "POST",
        body: { operationId: randomUUID(), confirmationId: confirmation.id, body: "Anon." },
      }),
      401,
      "not_signed_in",
    );
    await expectProblem(
      await queueFix(issue.id, contributor.cookie, { confirmationId: confirmation.id }),
      403,
      "fix_commit_confirmation_forbidden",
    );
    const hiddenState = FixCommitPreflightStateResponse.parse(
      await (
        await request(`/api/issues/${issue.id}/fix-commit-preflight`, {
          cookie: contributor.cookie,
        })
      ).json(),
    );
    expect(hiddenState.preflights.length).toBeGreaterThan(0);
    expect(hiddenState.preflights.every((preflight) => preflight.confirmation === null)).toBe(true);
    await expectProblem(
      await queueFix(issue.id, adminCookie, { confirmationId: randomUUID() }),
      404,
      "fix_commit_preflight_not_found",
    );

    // The confirm endpoint also refuses an existing confirmation owned by
    // another human rather than returning it across users.
    const creatorIssue = await createIssueInReview("confirm-creator-guard");
    const pendingRes = await request(`/api/issues/${creatorIssue.issue.id}/fix-commit-preflight`, {
      method: "POST",
      cookie: adminCookie,
      body: { runnerId: runner.id, target: { kind: "manual", revision: HEAD_1 } },
    });
    expect(pendingRes.status).toBe(201);
    const pending = FixCommitPreflight.parse(await pendingRes.json());
    const settledRes = await request(
      `/api/runners/${runner.id}/fix-commit-preflights/${pending.id}/result`,
      {
        method: "POST",
        token: credential,
        body: { state: "resolved", resolvedCommit: HEAD_1 },
      },
    );
    expect(settledRes.status).toBe(200);
    await database.db.insert(fixCommitConfirmations).values({
      id: randomUUID(),
      preflightId: pending.id,
      workspaceId,
      projectId,
      issueId: creatorIssue.issue.id,
      reviewVisitId: creatorIssue.visit.id,
      requirementsRevisionId: creatorIssue.revision.id,
      expectedReviewDispatchId: null,
      expectedReviewAttemptId: null,
      runnerId: runner.id,
      agentId: defaultAgentId,
      harness: null,
      model: null,
      effort: null,
      confirmedByHumanId: contributor.id,
      resolvedCommit: HEAD_1,
    });
    await expectProblem(
      await request(
        `/api/issues/${creatorIssue.issue.id}/fix-commit-preflight/${pending.id}/confirm`,
        {
          method: "POST",
          cookie: adminCookie,
          body: {
            runnerId: runner.id,
            agentId: defaultAgentId,
            reviewVisitId: creatorIssue.visit.id,
            requirementsRevisionId: creatorIssue.revision.id,
            expectedReviewDispatchId: null,
            expectedReviewAttemptId: null,
            resolvedCommit: HEAD_1,
          },
        },
      ),
      403,
      "fix_commit_confirmation_forbidden",
    );

    // Unsupported execution runner: preflight can be confirmed, queueing cannot.
    const preflightOnly = await enrollRunner(adminCookie, {
      name: "preflight-only",
      capable: false,
    });
    const unsupportedIssue = await createIssueInReview("queue-unsupported-runner");
    const unsupportedConfirmation = await confirmFix({
      issueId: unsupportedIssue.issue.id,
      visitId: unsupportedIssue.visit.id,
      runnerId: preflightOnly.runner.id,
      credential: preflightOnly.credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    await expectProblem(
      await queueFix(unsupportedIssue.issue.id, adminCookie, {
        confirmationId: unsupportedConfirmation.id,
      }),
      409,
      "pinned_commit_capability_unsupported",
    );
    expect(await countsForIssue(unsupportedIssue.issue.id)).toMatchObject({
      comments: 0,
      dispatches: 0,
      operations: 0,
      links: 0,
    });

    // Open review attempt: #445 requires idle Review; #448 owns interruption.
    const openIssue = await createIssueInReview("queue-open-review");
    const openAttempt = await seedOpenReviewDispatch(openIssue.issue.id, runner.id, "pending");
    const openConfirmation = await confirmFix({
      issueId: openIssue.issue.id,
      visitId: openIssue.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    expect(openConfirmation.expectedReviewDispatchId).toBe(openAttempt.dispatchId);
    expect(openConfirmation.expectedReviewAttemptId).toBe(openAttempt.attemptId);
    await expectProblem(
      await queueFix(openIssue.issue.id, adminCookie, { confirmationId: openConfirmation.id }),
      409,
      "review_attempt_active",
    );
    expect(await countsForIssue(openIssue.issue.id)).toMatchObject({
      comments: 0,
      dispatches: 1,
      operations: 0,
      links: 0,
    });

    // Stale requirements invalidate the confirmation.
    const stale = await request(`/api/issues/${issue.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { body: "Requirements changed after confirmation." },
    });
    expect(stale.status).toBe(200);
    const beforeStaleQueue = await countsForIssue(issue.id);
    await expectProblem(
      await queueFix(issue.id, adminCookie, { confirmationId: confirmation.id }),
      409,
      "fix_commit_confirmation_obsolete",
    );
    expect(await countsForIssue(issue.id)).toEqual(beforeStaleQueue);
    expect(beforeStaleQueue.comments).toBe(baseline.comments);
  });

  it("rejects queueing when the Runner is at capacity without partial writes", async () => {
    const { runner, credential } = await enrollRunner(adminCookie, {
      name: "capacity-runner",
      capable: true,
      maxConcurrency: 1,
    });
    const first = await createIssueInReview("queue-capacity-first");
    const second = await createIssueInReview("queue-capacity-second");
    const firstConfirmation = await confirmFix({
      issueId: first.issue.id,
      visitId: first.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const secondConfirmation = await confirmFix({
      issueId: second.issue.id,
      visitId: second.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const firstQueued = await queueFix(first.issue.id, adminCookie, {
      confirmationId: firstConfirmation.id,
      body: "First queued fix.",
    });
    expect(firstQueued.status).toBe(201);
    const beforeQueuedRefusal = await countsForIssue(second.issue.id);
    await expectProblem(
      await queueFix(second.issue.id, adminCookie, {
        confirmationId: secondConfirmation.id,
        body: "Capacity refusal from queued dispatch.",
      }),
      409,
      "runner_unavailable",
    );
    expect(await countsForIssue(second.issue.id)).toEqual(beforeQueuedRefusal);
    expect(beforeQueuedRefusal.comments).toBe(0);

    // An accepted dispatch counts even before its heartbeat reports a slot.
    const activeRunner = await enrollRunner(adminCookie, {
      name: "capacity-active-runner",
      capable: true,
      maxConcurrency: 1,
    });
    const activeIssue = await createIssueInReview("queue-capacity-active");
    const activeConfirmation = await confirmFix({
      issueId: activeIssue.issue.id,
      visitId: activeIssue.visit.id,
      runnerId: activeRunner.runner.id,
      credential: activeRunner.credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const occupying = await createIssueInReview("queue-capacity-occupying");
    await seedOpenReviewDispatch(occupying.issue.id, activeRunner.runner.id, "active");
    const beforeActiveRefusal = await countsForIssue(activeIssue.issue.id);
    await expectProblem(
      await queueFix(activeIssue.issue.id, adminCookie, {
        confirmationId: activeConfirmation.id,
        body: "Capacity refusal from active dispatch.",
      }),
      409,
      "runner_unavailable",
    );
    expect(await countsForIssue(activeIssue.issue.id)).toEqual(beforeActiveRefusal);
    expect(beforeActiveRefusal.comments).toBe(0);

    // #443 preview/confirm stays available while an attempt is open even when
    // that occupies the only slot; queueing still refuses the open attempt.
    const reviewRunner = await enrollRunner(adminCookie, {
      name: "capacity-preflight-review-runner",
      capable: true,
      maxConcurrency: 1,
    });
    const reviewIssue = await createIssueInReview("capacity-preflight-review");
    const reviewAttempt = await seedOpenReviewDispatch(
      reviewIssue.issue.id,
      reviewRunner.runner.id,
      "active",
    );
    const reviewConfirmation = await confirmFix({
      issueId: reviewIssue.issue.id,
      visitId: reviewIssue.visit.id,
      runnerId: reviewRunner.runner.id,
      credential: reviewRunner.credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    expect(reviewConfirmation.expectedReviewDispatchId).toBe(reviewAttempt.dispatchId);
    const reviewState = await request(`/api/issues/${reviewIssue.issue.id}/fix-commit-preflight`, {
      cookie: adminCookie,
    });
    expect(reviewState.status).toBe(200);
    const beforeReviewQueue = await countsForIssue(reviewIssue.issue.id);
    await expectProblem(
      await queueFix(reviewIssue.issue.id, adminCookie, {
        confirmationId: reviewConfirmation.id,
        body: "Open review still blocks queueing.",
      }),
      409,
      "review_attempt_active",
    );
    expect(await countsForIssue(reviewIssue.issue.id)).toEqual(beforeReviewQueue);
  });

  it("ignores expired pending reservations when checking runner capacity", async () => {
    const { runner, credential } = await enrollRunner(adminCookie, {
      name: "expired-capacity-runner",
      capable: true,
      maxConcurrency: 1,
    });
    const first = await createIssueInReview("capacity-expired-first");
    const second = await createIssueInReview("capacity-expired-second");
    const firstConfirmation = await confirmFix({
      issueId: first.issue.id,
      visitId: first.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const secondConfirmation = await confirmFix({
      issueId: second.issue.id,
      visitId: second.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const firstQueued = await queueFix(first.issue.id, adminCookie, {
      confirmationId: firstConfirmation.id,
      body: "First queued fix.",
    });
    expect(firstQueued.status).toBe(201);
    const firstResult = QueueFixResult.parse(await firstQueued.json());
    await database.db
      .update(runnerCommands)
      .set({
        createdAt: sql`statement_timestamp() - interval '2 hours'`,
        expiresAt: sql`statement_timestamp() - interval '1 hour'`,
      })
      .where(
        and(
          eq(runnerCommands.dispatchId, firstResult.dispatch.id),
          eq(runnerCommands.kind, "dispatch"),
        ),
      );
    const secondQueued = await queueFix(second.issue.id, adminCookie, {
      confirmationId: secondConfirmation.id,
      body: "Second after expiry.",
    });
    expect(secondQueued.status).toBe(201);
    expect(QueueFixResult.parse(await secondQueued.json()).outcome).toBe("queued");
  });

  it("rejects reassignment, active work and an open review attempt appearing after confirmation without partial writes", async () => {
    const other = await createHuman("Other Assignee");
    const { runner, credential } = await enrollRunner(adminCookie, {
      name: "ineligible-runner",
      capable: true,
    });
    const { issue, visit } = await createIssueInReview("queue-reassigned");
    const confirmation = await confirmFix({
      issueId: issue.id,
      visitId: visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const before = await countsForIssue(issue.id);
    const reassigned = await request(`/api/issues/${issue.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { assigneeHumanId: other.id },
    });
    expect(reassigned.status).toBe(200);
    const beforeReassignedQueue = await countsForIssue(issue.id);
    await expectProblem(
      await queueFix(issue.id, adminCookie, { confirmationId: confirmation.id }),
      409,
      "fix_commit_not_eligible",
    );
    expect(await countsForIssue(issue.id)).toEqual(beforeReassignedQueue);
    expect(beforeReassignedQueue.comments).toBe(before.comments);

    const activeIssue = await createIssueInReview("queue-active-work");
    const activeConfirmation = await confirmFix({
      issueId: activeIssue.issue.id,
      visitId: activeIssue.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const beforeActive = await countsForIssue(activeIssue.issue.id);
    await database.db.insert(runnerDispatches).values({
      id: randomUUID(),
      runnerId: runner.id,
      workspaceId,
      projectId,
      issueId: activeIssue.issue.id,
      requestedByHumanId: adminHumanId,
      agentId: defaultAgentId,
      dispatchAttemptId: randomUUID(),
      purpose: "implementation",
      state: "pending",
    });
    await expectProblem(
      await queueFix(activeIssue.issue.id, adminCookie, { confirmationId: activeConfirmation.id }),
      409,
      "fix_commit_not_eligible",
    );
    expect(await countsForIssue(activeIssue.issue.id)).toEqual({
      ...beforeActive,
      dispatches: beforeActive.dispatches + 1,
    });

    const reviewIssue = await createIssueInReview("queue-review-after-confirm");
    const reviewConfirmation = await confirmFix({
      issueId: reviewIssue.issue.id,
      visitId: reviewIssue.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    await seedOpenReviewDispatch(reviewIssue.issue.id, runner.id, "pending");
    const beforeReview = await countsForIssue(reviewIssue.issue.id);
    await expectProblem(
      await queueFix(reviewIssue.issue.id, adminCookie, { confirmationId: reviewConfirmation.id }),
      409,
      "fix_commit_confirmation_obsolete",
    );
    expect(await countsForIssue(reviewIssue.issue.id)).toEqual(beforeReview);
  });

  it("commits lazy expiry settlement before returning a stale confirmation conflict", async () => {
    const { runner, credential } = await enrollRunner(adminCookie, {
      name: "settle-stale-runner",
      capable: true,
    });
    const { issue, visit } = await createIssueInReview("queue-settle-stale");
    const confirmation = await confirmFix({
      issueId: issue.id,
      visitId: visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const stale = await request(`/api/issues/${issue.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { body: "Requirements changed after confirmation." },
    });
    expect(stale.status).toBe(200);
    const attempt = await seedOpenReviewDispatch(issue.id, runner.id, "active");
    if (attempt.sessionId === null) throw new Error("active review session missing");
    await database.db
      .update(workSessions)
      .set({ leaseExpiresAt: sql`statement_timestamp() - interval '1 minute'` })
      .where(eq(workSessions.id, attempt.sessionId));
    await expectProblem(
      await queueFix(issue.id, adminCookie, {
        confirmationId: confirmation.id,
        body: "Stale confirmation must not queue.",
      }),
      409,
      "fix_commit_confirmation_obsolete",
    );
    const [settled] = await database.db
      .select({ state: runnerDispatches.state, endedAt: runnerDispatches.endedAt })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, attempt.dispatchId));
    expect(settled?.state).toBe("ended");
    expect(settled?.endedAt).toBeInstanceOf(Date);
    const after = await countsForIssue(issue.id);
    expect(after).toMatchObject({ comments: 0, operations: 0, links: 0 });
  });

  it("reconciles concurrent identical submissions once and admits only one competing confirmation", async () => {
    const { runner, credential } = await enrollRunner(adminCookie, {
      name: "concurrency-runner",
      capable: true,
    });
    const { issue, visit } = await createIssueInReview("queue-duplicate-race");
    const confirmation = await confirmFix({
      issueId: issue.id,
      visitId: visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const operationId = `op-${randomUUID()}`;
    const body = { confirmationId: confirmation.id, body: "Concurrent identical.", operationId };
    const [first, second] = await raceQueueFixPairWithHeldIssueLock(
      issue.id,
      () => queueFix(issue.id, adminCookie, body),
      () => queueFix(issue.id, adminCookie, body),
    );
    expect([first.status, second.status]).toEqual([201, 201]);
    const resultA = QueueFixResult.parse(await first.json());
    const resultB = QueueFixResult.parse(await second.json());
    expect(resultA).toEqual(resultB);
    const counts = await countsForIssue(issue.id);
    expect(counts).toMatchObject({
      comments: 1,
      dispatches: 1,
      operations: 1,
      links: 1,
      commands: 1,
    });

    const competing = await createIssueInReview("queue-competing-race");
    const confirmationOne = await confirmFix({
      issueId: competing.issue.id,
      visitId: competing.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const confirmationTwo = await confirmFix({
      issueId: competing.issue.id,
      visitId: competing.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_2 },
      resolvedCommit: HEAD_2,
    });
    const [raceA, raceB] = await raceQueueFixPairWithHeldIssueLock(
      competing.issue.id,
      () =>
        queueFix(competing.issue.id, adminCookie, {
          confirmationId: confirmationOne.id,
          body: "Race attempt one.",
        }),
      () =>
        queueFix(competing.issue.id, adminCookie, {
          confirmationId: confirmationTwo.id,
          body: "Race attempt two.",
        }),
    );
    expect([raceA.status, raceB.status].toSorted((a, b) => a - b)).toEqual([201, 409]);
    const loser = raceA.status === 201 ? raceB : raceA;
    expect(loser.headers.get("content-type")).toBe("application/problem+json");
    expect(Problem.parse(await loser.json()).status).toBe(409);
    expect(await countsForIssue(competing.issue.id)).toMatchObject({
      comments: 1,
      dispatches: 1,
      operations: 1,
      links: 1,
      commands: 1,
    });
    const [row] = await database.db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, competing.issue.id));
    expect(row?.status).toBe("todo");
  });

  it("rolls back every effect when enqueuing the Runner command fails, then succeeds cleanly on retry", async () => {
    const { issue, visit } = await createIssueInReview("queue-enqueue-failure");
    const { runner, credential } = await enrollRunner(adminCookie, {
      name: "enqueue-fail-runner",
      capable: true,
    });
    await insertWebhook();
    const confirmation = await confirmFix({
      issueId: issue.id,
      visitId: visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const before = await countsForIssue(issue.id);
    const triggerName = `fail_fix_queue_enqueue_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const fnName = `fail_fix_queue_enqueue_fn_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    await database.sql.unsafe(`
      create function ${fnName}() returns trigger language plpgsql as $$
      begin
        if NEW.runner_id = '${runner.id}' then
          raise exception 'injected enqueue failure';
        end if;
        return NEW;
      end;
      $$
    `);
    await database.sql.unsafe(`
      create trigger ${triggerName} before insert on runner_commands
      for each row execute function ${fnName}()
    `);
    try {
      const failed = await queueFix(issue.id, adminCookie, {
        confirmationId: confirmation.id,
        body: "This must roll back.",
      });
      expect(failed.status).toBe(500);
    } finally {
      await database.sql.unsafe(`drop trigger if exists ${triggerName} on runner_commands`);
      await database.sql.unsafe(`drop function if exists ${fnName}()`);
    }
    expect(await countsForIssue(issue.id)).toEqual(before);
    const [stillReview] = await database.db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issue.id));
    expect(stillReview?.status).toBe("review");
    const [stillOpen] = await database.db
      .select({ exitedAt: issueReviewVisits.exitedAt })
      .from(issueReviewVisits)
      .where(eq(issueReviewVisits.id, visit.id));
    expect(stillOpen?.exitedAt).toBeNull();
    expect(
      await database.db
        .select()
        .from(fixCommitConfirmations)
        .where(eq(fixCommitConfirmations.id, confirmation.id)),
    ).toHaveLength(1);

    const retried = await queueFix(issue.id, adminCookie, {
      confirmationId: confirmation.id,
      body: "This now commits.",
    });
    expect(retried.status).toBe(201);
    expect(QueueFixResult.parse(await retried.json()).outcome).toBe("queued");
    expect((await countsForIssue(issue.id)).dispatches).toBe(1);
  });

  it("enforces live access on replay, hides with Trash, restores replay and scrubs feedback on purge", async () => {
    const owner = await createHuman("Runner Owner", { role: "contribute" });
    const agent = await createAgentForHuman(owner.id);
    const { runner, credential } = await enrollRunner(owner.cookie, {
      name: "owner-runner",
      agentId: agent.id,
      capable: true,
    });
    const { issue, visit } = await createIssueInReview("queue-retention");
    const confirmation = await confirmFix({
      issueId: issue.id,
      visitId: visit.id,
      cookie: owner.cookie,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const operationId = `op-${randomUUID()}`;
    const body = "Sensitive feedback text for retention proof.";
    const instructions = "Sensitive optional instructions for retention proof.";
    const original = await queueFix(issue.id, owner.cookie, {
      confirmationId: confirmation.id,
      body,
      prompt: instructions,
      operationId,
    });
    expect(original.status).toBe(201);
    const originalResult = QueueFixResult.parse(await original.json());

    await setProjectGrant(owner.id, "read");
    await expectProblem(
      await queueFix(issue.id, owner.cookie, {
        confirmationId: confirmation.id,
        body,
        prompt: instructions,
        operationId,
      }),
      403,
      "insufficient_dispatch_access",
    );
    await setProjectGrant(owner.id, null);
    await expectProblem(
      await queueFix(issue.id, owner.cookie, {
        confirmationId: confirmation.id,
        body,
        prompt: instructions,
        operationId,
      }),
      404,
      "issue_not_found",
    );
    await setProjectGrant(owner.id, "contribute");
    const recovered = await queueFix(issue.id, owner.cookie, {
      confirmationId: confirmation.id,
      body,
      prompt: instructions,
      operationId,
    });
    expect(recovered.status).toBe(201);
    expect(QueueFixResult.parse(await recovered.json())).toEqual(originalResult);
    expect(await countsForIssue(issue.id)).toMatchObject({
      comments: 1,
      dispatches: 1,
      operations: 1,
      links: 1,
    });
    expect(
      await database.db.select().from(notifications).where(eq(notifications.issueId, issue.id)),
    ).toEqual([
      expect.objectContaining({
        humanId: adminHumanId,
        kind: "handoff",
        summary: "Fix queued for implementation",
      }),
    ]);

    const deleted = await request(`/api/issues/${issue.id}`, {
      method: "DELETE",
      cookie: adminCookie,
    });
    expect(deleted.status).toBe(204);
    await expectProblem(
      await queueFix(issue.id, owner.cookie, {
        confirmationId: confirmation.id,
        body,
        prompt: instructions,
        operationId,
      }),
      404,
      "issue_not_found",
    );
    await expectProblem(
      await request(`/api/issues/${issue.id}/comments`, { cookie: owner.cookie }),
      404,
      "issue_not_found",
    );
    const [maxSeqRow] = await database.db
      .select({ maxSeq: sql<number>`coalesce(max(${runnerCommands.seq}), 0)::int` })
      .from(runnerCommands)
      .where(eq(runnerCommands.runnerId, runner.id));
    await database.db.insert(runnerCommands).values([
      {
        id: randomUUID(),
        runnerId: runner.id,
        dispatchId: originalResult.dispatch.id,
        dispatchAttemptId: originalResult.dispatch.dispatchAttemptId,
        seq: (maxSeqRow?.maxSeq ?? 0) + 1,
        kind: "cancel",
        payload: {
          dispatchId: originalResult.dispatch.id,
          dispatchAttemptId: originalResult.dispatch.dispatchAttemptId,
          issueId: issue.id,
          reason: "trashed",
        },
        createdAt: sql`statement_timestamp()`,
        expiresAt: sql`statement_timestamp() + interval '1 hour'`,
      },
      {
        id: randomUUID(),
        runnerId: runner.id,
        dispatchId: originalResult.dispatch.id,
        dispatchAttemptId: originalResult.dispatch.dispatchAttemptId,
        seq: (maxSeqRow?.maxSeq ?? 0) + 2,
        kind: "input_resolved",
        payload: {
          dispatchId: originalResult.dispatch.id,
          dispatchAttemptId: originalResult.dispatch.dispatchAttemptId,
          issueId: issue.id,
          questionId: "question-1",
          resolution: "answered",
          answer: "done",
        },
        createdAt: sql`statement_timestamp()`,
        expiresAt: sql`statement_timestamp() + interval '1 hour'`,
      },
    ]);
    const trashedPoll = await request(`/api/runners/${runner.id}/commands?afterSeq=0`, {
      token: credential,
    });
    expect(trashedPoll.status).toBe(200);
    const trashedCommands = RunnerCommandsResponse.parse(await trashedPoll.json()).commands;
    expect(
      trashedCommands.some(
        (command) =>
          command.kind === "dispatch" && command.dispatchId === originalResult.dispatch.id,
      ),
    ).toBe(false);
    expect(
      trashedCommands.some(
        (command) => command.kind === "cancel" && command.dispatchId === originalResult.dispatch.id,
      ),
    ).toBe(true);
    expect(
      trashedCommands.some(
        (command) =>
          command.kind === "input_resolved" && command.dispatchId === originalResult.dispatch.id,
      ),
    ).toBe(true);
    expect(JSON.stringify(trashedCommands)).not.toContain(body);
    expect(JSON.stringify(trashedCommands)).not.toContain(instructions);
    const laterSeq = (maxSeqRow?.maxSeq ?? 0) + 2;
    const acked = await request(`/api/runners/${runner.id}/commands/ack`, {
      method: "POST",
      token: credential,
      body: { upToSeq: laterSeq },
    });
    expect(acked.status).toBe(200);
    const [hiddenFixCommand] = await database.db
      .select({ ackedAt: runnerCommands.ackedAt })
      .from(runnerCommands)
      .where(
        and(
          eq(runnerCommands.dispatchId, originalResult.dispatch.id),
          eq(runnerCommands.kind, "dispatch"),
        ),
      );
    expect(hiddenFixCommand?.ackedAt).toBeNull();
    const restored = await request(`/api/issues/${issue.id}/restore`, {
      method: "POST",
      cookie: adminCookie,
    });
    expect(restored.status).toBe(200);
    const restoredPoll = await request(`/api/runners/${runner.id}/commands?afterSeq=${laterSeq}`, {
      token: credential,
    });
    expect(restoredPoll.status).toBe(200);
    const restoredCommands = RunnerCommandsResponse.parse(await restoredPoll.json()).commands;
    const restoredFixCommand = restoredCommands.find(
      (command) => command.kind === "dispatch" && command.dispatchId === originalResult.dispatch.id,
    );
    expect(restoredFixCommand).toBeDefined();
    expect(restoredFixCommand?.seq).toBeGreaterThan(laterSeq);
    expect(JSON.stringify(restoredFixCommand?.payload)).toContain(body);
    const restoredReplay = await queueFix(issue.id, owner.cookie, {
      confirmationId: confirmation.id,
      body,
      prompt: instructions,
      operationId,
    });
    expect(restoredReplay.status).toBe(201);
    expect(QueueFixResult.parse(await restoredReplay.json())).toEqual(originalResult);

    const trashedAgain = await request(`/api/issues/${issue.id}`, {
      method: "DELETE",
      cookie: adminCookie,
    });
    expect(trashedAgain.status).toBe(204);
    const purged = await request(`/api/issues/${issue.id}/purge`, {
      method: "POST",
      cookie: adminCookie,
    });
    expect(purged.status).toBe(200);
    expect(
      await database.db.select().from(issueComments).where(eq(issueComments.issueId, issue.id)),
    ).toEqual([]);
    expect(
      await database.db
        .select()
        .from(fixDispatchLinks)
        .where(eq(fixDispatchLinks.issueId, issue.id)),
    ).toEqual([]);
    expect(
      await database.db
        .select()
        .from(fixQueueOperations)
        .where(eq(fixQueueOperations.issueId, issue.id)),
    ).toEqual([]);
    const remainingCommands = await database.db
      .select({
        kind: runnerCommands.kind,
        ackedAt: runnerCommands.ackedAt,
        payload: runnerCommands.payload,
      })
      .from(runnerCommands)
      .where(inArray(runnerCommands.dispatchId, [originalResult.dispatch.id]));
    const retiredDispatchCommand = remainingCommands.find((command) => command.kind === "dispatch");
    expect(retiredDispatchCommand).toBeDefined();
    expect(retiredDispatchCommand?.ackedAt).not.toBeNull();
    expect(remainingCommands.length).toBeGreaterThan(0);
    for (const command of remainingCommands) {
      const serialized = JSON.stringify(command.payload);
      expect(serialized).not.toContain(body);
      expect(serialized).not.toContain(instructions);
      expect(serialized).not.toContain('"feedback"');
      expect(serialized).not.toContain('"fix"');
      expect(serialized).not.toContain('"prompt"');
    }
    const [purgedDispatch] = await database.db
      .select({
        prompt: runnerDispatches.prompt,
        state: runnerDispatches.state,
        endedAt: runnerDispatches.endedAt,
      })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, originalResult.dispatch.id));
    expect(purgedDispatch?.prompt).toBeNull();
    expect(purgedDispatch?.state).toBe("ended");
    expect(purgedDispatch?.endedAt).toBeInstanceOf(Date);
    const purgedPoll = await request(`/api/runners/${runner.id}/commands?afterSeq=0`, {
      token: credential,
    });
    expect(purgedPoll.status).toBe(200);
    const purgedCommands = RunnerCommandsResponse.parse(await purgedPoll.json()).commands;
    expect(
      purgedCommands.some(
        (command) =>
          command.kind === "dispatch" && command.dispatchId === originalResult.dispatch.id,
      ),
    ).toBe(false);
    expect(JSON.stringify(purgedCommands)).not.toContain(body);
    expect(JSON.stringify(purgedCommands)).not.toContain(instructions);
  });

  it("preserves an advanced cursor when a cumulative ack lands after restore", async () => {
    const { runner, credential } = await enrollRunner(adminCookie, {
      name: "restore-cursor-runner",
      capable: true,
    });
    const first = await createIssueInReview("restore-cursor-first");
    const firstConfirmation = await confirmFix({
      issueId: first.issue.id,
      visitId: first.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const second = await createIssueInReview("restore-cursor-second");
    const secondConfirmation = await confirmFix({
      issueId: second.issue.id,
      visitId: second.visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const firstQueued = await queueFix(first.issue.id, adminCookie, {
      confirmationId: firstConfirmation.id,
      body: "Hidden first fix feedback.",
      operationId: `op-${randomUUID()}`,
    });
    expect(firstQueued.status).toBe(201);
    const firstResult = QueueFixResult.parse(await firstQueued.json());
    const deleted = await request(`/api/issues/${first.issue.id}`, {
      method: "DELETE",
      cookie: adminCookie,
    });
    expect(deleted.status).toBe(204);
    const secondQueued = await queueFix(second.issue.id, adminCookie, {
      confirmationId: secondConfirmation.id,
      body: "Visible later fix.",
      operationId: `op-${randomUUID()}`,
    });
    expect(secondQueued.status).toBe(201);
    const secondResult = QueueFixResult.parse(await secondQueued.json());

    const trashedPoll = await request(`/api/runners/${runner.id}/commands?afterSeq=0`, {
      token: credential,
    });
    expect(trashedPoll.status).toBe(200);
    const trashedCommands = RunnerCommandsResponse.parse(await trashedPoll.json()).commands;
    expect(
      trashedCommands.some(
        (command) => command.kind === "dispatch" && command.dispatchId === firstResult.dispatch.id,
      ),
    ).toBe(false);
    expect(
      trashedCommands.filter(
        (command) => command.kind === "dispatch" && command.dispatchId === secondResult.dispatch.id,
      ),
    ).toHaveLength(1);
    const advancedSeq = Math.max(...trashedCommands.map((command) => command.seq));
    expect(advancedSeq).toBeGreaterThan(0);

    const restored = await request(`/api/issues/${first.issue.id}/restore`, {
      method: "POST",
      cookie: adminCookie,
    });
    expect(restored.status).toBe(200);
    const acked = await request(`/api/runners/${runner.id}/commands/ack`, {
      method: "POST",
      token: credential,
      body: { upToSeq: advancedSeq },
    });
    expect(acked.status).toBe(200);
    const [hiddenFix] = await database.db
      .select({ ackedAt: runnerCommands.ackedAt, seq: runnerCommands.seq })
      .from(runnerCommands)
      .where(
        and(
          eq(runnerCommands.dispatchId, firstResult.dispatch.id),
          eq(runnerCommands.kind, "dispatch"),
        ),
      );
    expect(hiddenFix?.ackedAt).toBeNull();
    expect(hiddenFix?.seq).toBeGreaterThan(advancedSeq);

    const restoredPoll = await request(
      `/api/runners/${runner.id}/commands?afterSeq=${advancedSeq}`,
      { token: credential },
    );
    expect(restoredPoll.status).toBe(200);
    const restoredCommands = RunnerCommandsResponse.parse(await restoredPoll.json()).commands;
    const firstAfterRestore = restoredCommands.filter(
      (command) => command.kind === "dispatch" && command.dispatchId === firstResult.dispatch.id,
    );
    expect(firstAfterRestore).toHaveLength(1);
    expect(
      restoredCommands.some(
        (command) => command.kind === "dispatch" && command.dispatchId === secondResult.dispatch.id,
      ),
    ).toBe(false);
    expect(JSON.stringify(firstAfterRestore[0]?.payload)).toContain("Hidden first fix feedback.");
    const finalSeq = firstAfterRestore[0]?.seq;
    if (finalSeq === undefined) throw new Error("restored fix command missing");
    const finalAck = await request(`/api/runners/${runner.id}/commands/ack`, {
      method: "POST",
      token: credential,
      body: { upToSeq: finalSeq },
    });
    expect(finalAck.status).toBe(200);
    const emptyPoll = await request(`/api/runners/${runner.id}/commands?afterSeq=${finalSeq}`, {
      token: credential,
    });
    expect(emptyPoll.status).toBe(200);
    expect(RunnerCommandsResponse.parse(await emptyPoll.json()).commands).toEqual([]);
  });

  it("matches issue lifecycle and runner dispatch Spock traces for the atomic queue_fix transition", async () => {
    const { runner, credential } = await enrollRunner(adminCookie, {
      name: "spock-trace-runner",
      capable: true,
    });
    const created = await request(`/api/projects/${projectId}/issues`, {
      method: "POST",
      cookie: adminCookie,
      body: { title: "queue-spock", body: "Initial requirements" },
    });
    expect(created.status).toBe(201);
    const issue = Issue.parse(await created.json());

    const observeIssue = async (targetIssueId = issue.id) => {
      const [row] = await database.db.select().from(issues).where(eq(issues.id, targetIssueId));
      if (row === undefined) throw new Error("trace issue missing");
      const sessions = await database.db
        .select({
          live: sql<boolean>`${workSessions.status} = 'active' and ${workSessions.leaseExpiresAt} > statement_timestamp()`,
        })
        .from(workSessions)
        .where(eq(workSessions.issueId, targetIssueId));
      const openVisit = await database.db
        .select({
          id: issueReviewVisits.id,
          requirementsRevisionId: issueReviewVisits.requirementsRevisionId,
        })
        .from(issueReviewVisits)
        .where(
          and(
            eq(issueReviewVisits.issueId, targetIssueId),
            sql`${issueReviewVisits.exitedAt} is null`,
          ),
        );
      const [latestRevision] = await database.db
        .select({ id: issueRequirementsRevisions.id })
        .from(issueRequirementsRevisions)
        .where(eq(issueRequirementsRevisions.issueId, targetIssueId))
        .orderBy(desc(issueRequirementsRevisions.revision))
        .limit(1);
      const dispatches = await database.db
        .select({ state: runnerDispatches.state })
        .from(runnerDispatches)
        .where(eq(runnerDispatches.issueId, targetIssueId));
      const pending = dispatches.filter((dispatch) => dispatch.state === "pending").length;
      const uncertain = dispatches.filter((dispatch) => dispatch.state === "uncertain").length;
      if (pending > 1 || uncertain > 1 || (pending > 0 && uncertain > 0)) {
        throw new Error("trace found simultaneous open dispatches");
      }
      const reservation =
        uncertain === 1
          ? "UncertainReservation"
          : pending === 1
            ? "PendingReservation"
            : "NoReservation";
      let answeredInTrash = false;
      if (row.deletedAt !== null) {
        const [answered] = await database.db
          .select({ id: projectActivity.id })
          .from(projectActivity)
          .where(
            and(
              eq(projectActivity.issueId, targetIssueId),
              eq(projectActivity.type, "issue_question_answered"),
              sql`${projectActivity.createdAt} >= ${row.deletedAt.toISOString()}::timestamptz`,
            ),
          )
          .limit(1);
        answeredInTrash = answered !== undefined;
      }
      return {
        status:
          row.status === "review"
            ? "Review"
            : row.status === "todo"
              ? "Todo"
              : row.status === "backlog"
                ? "Backlog"
                : row.status === "in_progress"
                  ? "InProgress"
                  : row.status === "done"
                    ? "Done"
                    : "Cancelled",
        needs_input: row.needsInput,
        session: sessions.some((session) => session.live) ? "LiveSession" : "NoSession",
        trashed: row.deletedAt !== null,
        purged: row.purgedAt !== null,
        closed_at: row.closedAt !== null,
        answered_in_trash: answeredInTrash,
        open_visit: openVisit.length === 1,
        requirements_fresh:
          openVisit[0] === undefined || latestRevision?.id === openVisit[0].requirementsRevisionId,
        reservation,
      };
    };

    const observeFixQueue = async () => {
      const operations = await database.db
        .select({
          dispatchId: fixQueueOperations.dispatchId,
          commentId: fixQueueOperations.commentId,
        })
        .from(fixQueueOperations)
        .where(eq(fixQueueOperations.issueId, issue.id));
      const dispatches = await database.db
        .select({ id: runnerDispatches.id, state: runnerDispatches.state })
        .from(runnerDispatches)
        .where(eq(runnerDispatches.issueId, issue.id));
      if (dispatches.some((dispatch) => dispatch.state !== "pending")) {
        throw new Error("trace only models the queued pending dispatch");
      }
      const dispatchIds = dispatches.map((dispatch) => dispatch.id);
      const commands =
        dispatchIds.length === 0
          ? []
          : await database.db
              .select({ id: runnerCommands.id })
              .from(runnerCommands)
              .where(
                and(
                  inArray(runnerCommands.dispatchId, dispatchIds),
                  eq(runnerCommands.kind, "dispatch"),
                ),
              );
      const tokens =
        dispatchIds.length === 0
          ? []
          : await database.db
              .select({ id: dispatchTokens.id })
              .from(dispatchTokens)
              .where(
                and(
                  inArray(dispatchTokens.dispatchId, dispatchIds),
                  sql`${dispatchTokens.revokedAt} is null`,
                ),
              );
      const queuedFeedbackCommentId = operations[0]?.commentId;
      const feedbackComment =
        queuedFeedbackCommentId === undefined
          ? undefined
          : (
              await database.db
                .select({ id: issueComments.id })
                .from(issueComments)
                .where(
                  and(
                    eq(issueComments.issueId, issue.id),
                    eq(issueComments.id, queuedFeedbackCommentId),
                  ),
                )
                .limit(1)
            )[0];
      return {
        operation: operations.length > 0 ? "Stored" : "Fresh",
        dispatch: dispatches.length > 0 ? "Pending" : "Absent",
        token: tokens.length > 0 ? "ActiveToken" : "NoToken",
        command_queued: commands.length > 0,
        feedback_posted: feedbackComment !== undefined,
        reservation: dispatches.length > 0,
        duplicated: operations.length > 1 || dispatches.length > 1 || commands.length > 1,
      };
    };

    const fixQueueTrace = createTrace(await observeFixQueue());
    const issueTrace = createTrace(await observeIssue());
    const moved = await request(`/api/issues/${issue.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { status: "review" },
    });
    expect(moved.status).toBe(200);
    issueTrace.step("manual_review", await observeIssue());
    const edited = await request(`/api/issues/${issue.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { body: "Updated requirements after entering review." },
    });
    expect(edited.status).toBe(200);
    issueTrace.step("edit_requirements", await observeIssue());
    const [visit] = await database.db
      .select()
      .from(issueReviewVisits)
      .where(
        and(eq(issueReviewVisits.issueId, issue.id), sql`${issueReviewVisits.exitedAt} is null`),
      );
    if (visit === undefined) throw new Error("trace visit missing");
    const confirmation = await confirmFix({
      issueId: issue.id,
      visitId: visit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const operationId = `op-${randomUUID()}`;
    const queued = await queueFix(issue.id, adminCookie, {
      confirmationId: confirmation.id,
      body: "Atomic queue trace.",
      operationId,
    });
    expect(queued.status).toBe(201);
    const queuedResult = QueueFixResult.parse(await queued.json());
    issueTrace.step("queue_fix", await observeIssue());
    fixQueueTrace.step("queue_fix", await observeFixQueue());
    await expect(issueTrace).toConformTo("spec/issue_lifecycle.spock", {
      model: "safe",
      requireAllFields: true,
    });
    const replayed = await queueFix(issue.id, adminCookie, {
      confirmationId: confirmation.id,
      body: "Atomic queue trace.",
      operationId,
    });
    expect(replayed.status).toBe(201);
    expect(QueueFixResult.parse(await replayed.json())).toEqual(queuedResult);
    fixQueueTrace.step("replay_same", await observeFixQueue());
    const conflictingReplay = await queueFix(issue.id, adminCookie, {
      confirmationId: confirmation.id,
      body: "Changed feedback under the same operation ID.",
      operationId,
    });
    await expectProblem(conflictingReplay, 409, "fix_queue_operation_conflict");
    fixQueueTrace.step("reject_changed_input", await observeFixQueue());
    await expect(fixQueueTrace).toConformTo("spec/fix_queue.spock", {
      model: "safe",
      requireAllFields: true,
    });

    const observeDispatch = async () => {
      const [row] = await database.db
        .select()
        .from(runnerDispatches)
        .where(eq(runnerDispatches.id, queuedResult.dispatch.id));
      if (row === undefined) throw new Error("trace dispatch missing");
      const tokens = await database.db
        .select({ id: dispatchTokens.id, revokedAt: dispatchTokens.revokedAt })
        .from(dispatchTokens)
        .where(eq(dispatchTokens.dispatchId, row.id));
      const [expiredCommand] = await database.db
        .select({ id: runnerCommands.id })
        .from(runnerCommands)
        .where(
          and(
            eq(runnerCommands.dispatchId, row.id),
            eq(runnerCommands.kind, "dispatch"),
            sql`${runnerCommands.expiresAt} <= statement_timestamp()`,
          ),
        )
        .limit(1);
      const [fixLink] = await database.db
        .select({ dispatchId: fixDispatchLinks.dispatchId })
        .from(fixDispatchLinks)
        .where(eq(fixDispatchLinks.dispatchId, row.id))
        .limit(1);
      return {
        dispatch_state:
          row.state === "pending"
            ? "Pending"
            : row.state === "active"
              ? "Active"
              : row.state === "uncertain"
                ? "Uncertain"
                : "Ended",
        accepted_at: row.acceptedAt !== null,
        ended_at: row.endedAt !== null,
        token:
          tokens.length === 0
            ? "NoToken"
            : tokens.some((token) => token.revokedAt === null)
              ? "ActiveToken"
              : "RevokedToken",
        command_expired:
          (row.state === "pending" || (row.state === "ended" && row.acceptedAt === null)) &&
          expiredCommand !== undefined,
        fix_start: fixLink !== undefined,
      };
    };
    const dispatchTrace = createTrace(await observeDispatch());
    await database.db
      .update(runnerCommands)
      .set({
        createdAt: sql`statement_timestamp() - interval '2 hours'`,
        expiresAt: sql`statement_timestamp() - interval '1 hour'`,
      })
      .where(
        and(
          eq(runnerCommands.dispatchId, queuedResult.dispatch.id),
          eq(runnerCommands.kind, "dispatch"),
        ),
      );
    dispatchTrace.step("command_expires", await observeDispatch());
    const expiredAccept = await request(
      `/api/runners/${runner.id}/dispatches/${queuedResult.dispatch.id}/accept`,
      { method: "POST", token: credential },
    );
    expect(expiredAccept.status).toBe(409);
    dispatchTrace.step("expire_pending", await observeDispatch());
    await expect(dispatchTrace).toConformTo("spec/runner_dispatch.spock", {
      model: "fix_queue_safe",
      requireAllFields: true,
    });

    const purgeCreated = await request(`/api/projects/${projectId}/issues`, {
      method: "POST",
      cookie: adminCookie,
      body: { title: "queue-purge-trace", body: "Initial requirements" },
    });
    expect(purgeCreated.status).toBe(201);
    const purgeIssue = Issue.parse(await purgeCreated.json());
    const purgeTrace = createTrace(await observeIssue(purgeIssue.id));
    const purgeMoved = await request(`/api/issues/${purgeIssue.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { status: "review" },
    });
    expect(purgeMoved.status).toBe(200);
    purgeTrace.step("manual_review", await observeIssue(purgeIssue.id));
    const [purgeVisit] = await database.db
      .select()
      .from(issueReviewVisits)
      .where(
        and(
          eq(issueReviewVisits.issueId, purgeIssue.id),
          sql`${issueReviewVisits.exitedAt} is null`,
        ),
      );
    if (purgeVisit === undefined) throw new Error("purge trace visit missing");
    const purgeConfirmation = await confirmFix({
      issueId: purgeIssue.id,
      visitId: purgeVisit.id,
      runnerId: runner.id,
      credential,
      target: { kind: "manual", revision: HEAD_1 },
      resolvedCommit: HEAD_1,
    });
    const purgeQueued = await queueFix(purgeIssue.id, adminCookie, {
      confirmationId: purgeConfirmation.id,
      body: "Queued fix purged from Trash.",
      operationId: `op-${randomUUID()}`,
    });
    expect(purgeQueued.status).toBe(201);
    purgeTrace.step("queue_fix", await observeIssue(purgeIssue.id));
    const purgeTrashed = await request(`/api/issues/${purgeIssue.id}`, {
      method: "DELETE",
      cookie: adminCookie,
    });
    expect(purgeTrashed.status).toBe(204);
    purgeTrace.step("trash", await observeIssue(purgeIssue.id));
    const purgedIssue = await request(`/api/issues/${purgeIssue.id}/purge`, {
      method: "POST",
      cookie: adminCookie,
    });
    expect(purgedIssue.status).toBe(200);
    purgeTrace.step("purge", await observeIssue(purgeIssue.id));
    await expect(purgeTrace).toConformTo("spec/issue_lifecycle.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });
});
