/**
 * #407: preview and confirm an authorized comparison against the real server,
 * Postgres constraints and HTTP boundary. The review rollout flag is gated;
 * both the gated app and an integration-enabled app share one migrated
 * database so unlimited eligibility, old-Runner and obsolete-confirmation
 * behavior is exercised without mocks.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { ConfirmReviewPreflightRequest, CreateReviewPreflightRequest } from "@orrery/contract";
import {
  DeviceCodeResponse,
  HostCredentialResponse,
  Issue,
  Problem,
  ReviewPreflight,
  ReviewPreflightStateResponse,
  ReviewTargetConfirmation,
  Runner,
  type HarnessCatalog,
} from "@orrery/contract";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import {
  agents,
  browserSessions,
  humans,
  issueRequirementsRevisions,
  issueReviewHandoffs,
  issueReviewVisits,
  issues,
  projectAccessGrants,
  projects,
  reviewPreflightConfirmations,
  reviewPreflights,
  runnerCommands,
  runners,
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

const SECRET = "review-preflight-test-bootstrap-secret-12345";
const ADMIN_EMAIL = "preflight-admin@example.com";
const ADMIN_PASSWORD = "preflight-admin-password";
const PUBLIC_URL = "http://orrery.test";
const fingerprint = tokenHash("/home/secret/preflight-repo");

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const OTHER = "c".repeat(40);

const capableCatalog: HarnessCatalog = {
  harnesses: [],
  probedAt: "2026-12-27T00:00:00.000Z",
  reviewSupport: {
    version: 1,
    targetResolution: { version: 1, supported: true },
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

async function addMember(
  humanId: string,
  level: "read" | "contribute" | "manage",
): Promise<string> {
  await database.db.insert(workspaceMemberships).values({
    id: randomUUID(),
    workspaceId,
    humanId,
    isOwner: false,
  });
  await database.db.insert(projectAccessGrants).values({
    id: randomUUID(),
    projectId,
    humanId,
    level,
    grantedByHumanId: adminHumanId,
  });
  return await browserCookie(humanId);
}

async function enrollHost(cookie: string, name = "preflight-laptop") {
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
  options: { agentId?: string; catalog?: HarnessCatalog } = {},
) {
  const res = await request("/api/runners/register", {
    method: "POST",
    body: {
      workspaceId,
      projectId,
      agentId: options.agentId ?? defaultAgentId,
      repoFingerprint: fingerprint,
      ...(options.catalog === undefined ? {} : { harnessCatalog: options.catalog }),
    },
    token: credential,
  });
  expect(res.status).toBe(201);
  return Runner.parse(await res.json());
}

async function createIssue(title: string) {
  const res = await request(`/api/projects/${projectId}/issues`, {
    method: "POST",
    body: { title: `${title}-${randomUUID()}` },
    cookie: adminCookie,
  });
  expect(res.status).toBe(201);
  return Issue.parse(await res.json()).id;
}

async function createReviewIssue(title: string): Promise<string> {
  const issueId = await createIssue(title);
  const moved = await request(`/api/issues/${issueId}`, {
    method: "PATCH",
    body: { status: "review" },
    cookie: adminCookie,
  });
  expect(moved.status).toBe(200);
  return issueId;
}

async function openVisit(issueId: string) {
  return one(
    await database.db
      .select()
      .from(issueReviewVisits)
      .where(
        and(eq(issueReviewVisits.issueId, issueId), sql`${issueReviewVisits.exitedAt} is null`),
      ),
  );
}

async function createPreflight(
  issueId: string,
  runnerId: string,
  body: CreateReviewPreflightRequest,
  cookie = adminCookie,
) {
  return await request(`/api/issues/${issueId}/review-preflight`, {
    method: "POST",
    body,
    cookie,
  });
}

async function reportResult(
  runnerId: string,
  preflightId: string,
  credential: string,
  body: unknown,
) {
  return await request(`/api/runners/${runnerId}/review-preflights/${preflightId}/result`, {
    method: "POST",
    body,
    token: credential,
  });
}

async function confirmPreflight(
  issueId: string,
  preflightId: string,
  body: ConfirmReviewPreflightRequest,
  cookie = adminCookie,
) {
  return await request(`/api/issues/${issueId}/review-preflight/${preflightId}/confirm`, {
    method: "POST",
    body,
    cookie,
  });
}

async function resolvedPreflight(
  issueId: string,
  runner: { id: string; credential: string },
  base = BASE,
  head = HEAD,
) {
  const created = await createPreflight(issueId, runner.id, {
    runnerId: runner.id,
    target: { kind: "manual", base: "main", head: "feature" },
  });
  expect(created.status).toBe(201);
  const pending = ReviewPreflight.parse(await created.json());
  const reported = await reportResult(runner.id, pending.id, runner.credential, {
    state: "resolved",
    baseCommit: base,
    headCommit: head,
    fileCount: 2,
    additions: 7,
    deletions: 3,
    files: [
      { path: "src/a.txt", status: "modified", additions: 5, deletions: 1, binary: false },
      { path: "src/b.bin", status: "added", additions: 2, deletions: 2, binary: true },
    ],
  });
  expect(reported.status).toBe(200);
  return ReviewPreflight.parse(await reported.json());
}

async function ackResolveCommands(runnerId: string, credential: string): Promise<void> {
  const [latestCommand] = await database.db
    .select({ seq: runnerCommands.seq })
    .from(runnerCommands)
    .where(
      and(eq(runnerCommands.runnerId, runnerId), eq(runnerCommands.kind, "resolve_review_target")),
    )
    .orderBy(desc(runnerCommands.seq))
    .limit(1);
  if (latestCommand === undefined) return;
  const acked = await request(`/api/runners/${runnerId}/commands/ack`, {
    method: "POST",
    body: { upToSeq: latestCommand.seq },
    token: credential,
  });
  expect(acked.status).toBe(200);
}

/** Read the trace state from real HTTP responses and Postgres rows, never literals. */
async function observePreflightTrace(
  issueId: string,
  runnerId: string,
): Promise<Record<string, unknown>> {
  const stateResponse = await request(`/api/issues/${issueId}/review-preflight`, {
    cookie: adminCookie,
  });
  expect(stateResponse.status).toBe(200);
  const state = ReviewPreflightStateResponse.parse(await stateResponse.json());
  const [issue] = await database.db
    .select({ status: issues.status })
    .from(issues)
    .where(eq(issues.id, issueId));
  if (issue === undefined) throw new Error("trace issue disappeared");
  const latest = state.preflights[0];
  const [command] =
    latest === undefined
      ? []
      : await database.db
          .select({ ackedAt: runnerCommands.ackedAt })
          .from(runnerCommands)
          .where(
            and(
              eq(runnerCommands.runnerId, runnerId),
              eq(runnerCommands.kind, "resolve_review_target"),
              sql`${runnerCommands.payload} ->> 'preflightId' = ${latest.id}`,
            ),
          )
          .orderBy(desc(runnerCommands.seq))
          .limit(1);
  const runner = state.runners.find((option) => option.id === runnerId);
  const capabilityCodes = new Set([
    "review_support_missing",
    "review_support_version_unsupported",
    "review_target_resolution_unsupported",
  ]);
  const runnerCapable =
    runner !== undefined && !runner.reasons.some((reason) => capabilityCodes.has(reason.code));
  return {
    preflight:
      latest === undefined
        ? "NoPreflight"
        : latest.state === "pending"
          ? "Pending"
          : latest.state === "resolved"
            ? "Resolved"
            : "Failed",
    confirmation:
      latest?.confirmation !== null && latest?.confirmation !== undefined
        ? "Confirmed"
        : "NoConfirmation",
    runner_support: runnerCapable ? "Capable" : "OldRunner",
    gate_open: !state.eligibility.reasons.some((reason) => reason.code === "review_unavailable"),
    eligible: state.eligibility.eligible,
    pair_matches:
      latest === undefined ||
      latest.confirmation === null ||
      (latest.baseCommit === latest.confirmation.baseCommit &&
        latest.headCommit === latest.confirmation.headCommit),
    issue_place: issue.status === "review" ? "InReview" : "LeftReview",
    visit_age:
      latest === undefined || latest.reviewVisitId === state.openVisit?.id
        ? "SameVisit"
        : "VisitChanged",
    requirements_age:
      latest === undefined ||
      latest.requirementsRevisionId === state.openVisit?.currentRequirementsRevisionId
        ? "SameRevision"
        : "RevisionChanged",
    command_queued: latest !== undefined && command !== undefined && command.ackedAt === null,
  };
}

async function runnerCommandCount(runnerId: string): Promise<number> {
  const rows = await database.db
    .select({ id: runnerCommands.id })
    .from(runnerCommands)
    .where(eq(runnerCommands.runnerId, runnerId));
  return rows.length;
}

async function preflightCount(issueId: string): Promise<number> {
  const rows = await database.db
    .select({ id: reviewPreflights.id })
    .from(reviewPreflights)
    .where(eq(reviewPreflights.issueId, issueId));
  return rows.length;
}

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
  const features = createFeatures(database, config, createLogger("error"), undefined, {
    integrationReviewAttempts: true,
  });
  app = createApp({ features, publicUrl: PUBLIC_URL, log: createLogger("error") });
  const closedFeatures = createFeatures(database, config, createLogger("error"));
  closedApp = createApp({
    features: closedFeatures,
    publicUrl: PUBLIC_URL,
    log: createLogger("error"),
  });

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
      .values({ id: randomUUID(), kind: "shared", name: "Preflight workspace" })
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
      name: "Preflight repo",
      key: `P${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
      createdByHumanId: adminHumanId,
    })
    .returning();
  projectId = project!.id;
  const [agent] = await database.db
    .insert(agents)
    .values({ id: randomUUID(), humanId: adminHumanId, name: `preflight-agent-${randomUUID()}` })
    .returning();
  defaultAgentId = agent!.id;
});

afterEach(async () => {
  await database.db.transaction(async (tx) => {
    for (const table of [
      "review_preflight_confirmations",
      "review_preflights",
      "review_attempt_contexts",
      "issue_review_handoffs",
      "issue_review_visits",
      "issue_requirements_revisions",
      "runner_commands",
      "runner_dispatches",
      "dispatch_tokens",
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
      "knowledge_entries",
      "issues",
      "project_access_grants",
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

describe("review preflight rollout gate (#407)", () => {
  it("keeps preview and confirmation closed while the flag is off", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential, { catalog: capableCatalog });
    const issueId = await createReviewIssue("gated");

    const state = await closedRequest(`/api/issues/${issueId}/review-preflight`, {
      cookie: adminCookie,
    });
    expect(state.status).toBe(200);
    const parsed = ReviewPreflightStateResponse.parse(await state.json());
    expect(parsed.eligibility.eligible).toBe(false);
    expect(parsed.eligibility.reasons.map((reason) => reason.code)).toContain("review_unavailable");

    await expectProblem(
      await closedRequest(`/api/issues/${issueId}/review-preflight`, {
        method: "POST",
        body: { runnerId: runner.id, target: { kind: "manual", base: "main", head: "feature" } },
        cookie: adminCookie,
      }),
      409,
      "review_unavailable",
    );
    expect(await preflightCount(issueId)).toBe(0);
    expect(await runnerCommandCount(runner.id)).toBe(0);

    const preflight = await resolvedPreflight(issueId, {
      id: runner.id,
      credential: host.credential,
    });
    await expectProblem(
      await closedRequest(`/api/issues/${issueId}/review-preflight/${preflight.id}/confirm`, {
        method: "POST",
        body: {
          runnerId: runner.id,
          reviewVisitId: preflight.reviewVisitId,
          requirementsRevisionId: preflight.requirementsRevisionId,
          baseCommit: BASE,
          headCommit: HEAD,
        },
        cookie: adminCookie,
      }),
      409,
      "review_unavailable",
    );
  });

  it("returns 404 for outsiders and hides confirmations from ineligible viewers", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential, { catalog: capableCatalog });
    const issueId = await createReviewIssue("hidden");
    const preflight = await resolvedPreflight(issueId, {
      id: runner.id,
      credential: host.credential,
    });
    const confirmation = await confirmPreflight(issueId, preflight.id, {
      runnerId: runner.id,
      reviewVisitId: preflight.reviewVisitId,
      requirementsRevisionId: preflight.requirementsRevisionId,
      baseCommit: BASE,
      headCommit: HEAD,
    });
    expect(confirmation.status).toBe(200);
    const confirmed = ReviewTargetConfirmation.parse(await confirmation.json());

    const outsider = await insertHuman(`${randomUUID()}@example.com`);
    const outsiderCookie = await browserCookie(outsider.id);
    await expectProblem(
      await request(`/api/issues/${issueId}/review-preflight`, { cookie: outsiderCookie }),
      404,
      "issue_not_found",
    );
    await expectProblem(
      await createPreflight(
        issueId,
        runner.id,
        { runnerId: runner.id, target: { kind: "manual", base: "main", head: "feature" } },
        outsiderCookie,
      ),
      404,
      "issue_not_found",
    );

    const reader = await insertHuman(`${randomUUID()}@example.com`);
    const readerCookie = await addMember(reader.id, "read");
    const readerState = await request(`/api/issues/${issueId}/review-preflight`, {
      cookie: readerCookie,
    });
    expect(readerState.status).toBe(200);
    const parsed = ReviewPreflightStateResponse.parse(await readerState.json());
    expect(parsed.eligibility.eligible).toBe(false);
    expect(parsed.eligibility.reasons.map((reason) => reason.code)).toContain("not_contributor");
    expect(parsed.runners).toEqual([]);
    expect(parsed.preflights).toHaveLength(1);
    expect(parsed.preflights[0]?.confirmation).toBeNull();
    await expectProblem(
      await confirmPreflight(
        issueId,
        preflight.id,
        {
          runnerId: runner.id,
          reviewVisitId: preflight.reviewVisitId,
          requirementsRevisionId: preflight.requirementsRevisionId,
          baseCommit: BASE,
          headCommit: HEAD,
        },
        readerCookie,
      ),
      403,
      "runner_forbidden",
    );

    const adminState = await request(`/api/issues/${issueId}/review-preflight`, {
      cookie: adminCookie,
    });
    const adminParsed = ReviewPreflightStateResponse.parse(await adminState.json());
    expect(adminParsed.preflights[0]?.confirmation).toEqual(confirmed);
    expect(JSON.stringify(adminParsed)).not.toMatch(/\/home\/|checkout-|repoPath/i);
  });

  it("hides a confirmation from other contributors and whenever its Runner is ineligible", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential, { catalog: capableCatalog });
    const issueId = await createReviewIssue("hidden-runner");
    const preflight = await resolvedPreflight(issueId, {
      id: runner.id,
      credential: host.credential,
    });
    const confirmResponse = await confirmPreflight(issueId, preflight.id, {
      runnerId: runner.id,
      reviewVisitId: preflight.reviewVisitId,
      requirementsRevisionId: preflight.requirementsRevisionId,
      baseCommit: BASE,
      headCommit: HEAD,
    });
    expect(confirmResponse.status).toBe(200);
    const confirmed = ReviewTargetConfirmation.parse(await confirmResponse.json());

    // A contributor eligible for the issue still cannot see a confirmation
    // bound to a Runner they do not own (and cannot confirm).
    const contributor = await insertHuman(`${randomUUID()}@example.com`);
    const contributorCookie = await addMember(contributor.id, "contribute");
    const contributorState = await request(`/api/issues/${issueId}/review-preflight`, {
      cookie: contributorCookie,
    });
    expect(contributorState.status).toBe(200);
    const contributorParsed = ReviewPreflightStateResponse.parse(await contributorState.json());
    expect(contributorParsed.eligibility.eligible).toBe(true);
    expect(contributorParsed.runners).toEqual([]);
    expect(contributorParsed.preflights[0]?.confirmation).toBeNull();

    // The owner stops seeing it as soon as the Runner is no longer eligible.
    await database.db
      .update(runners)
      .set({ revokedAt: new Date() })
      .where(eq(runners.id, runner.id));
    const revokedState = await request(`/api/issues/${issueId}/review-preflight`, {
      cookie: adminCookie,
    });
    const revokedParsed = ReviewPreflightStateResponse.parse(await revokedState.json());
    expect(revokedParsed.eligibility.eligible).toBe(true);
    expect(revokedParsed.runners.find((candidate) => candidate.id === runner.id)?.eligible).toBe(
      false,
    );
    expect(revokedParsed.preflights[0]?.confirmation).toBeNull();
    expect(
      (await request(`/api/issues/${issueId}/review-preflight`, { cookie: adminCookie })).status,
    ).toBe(200);
    // Keep the assertion honest: the confirmation exists and was hidden only by eligibility.
    expect(confirmed.issueId).toBe(issueId);
  });

  it("checks contributor, owner, assignee and old-Runner eligibility before a command", async () => {
    const oldHost = await enrollHost(adminCookie, "old-runner-host");
    const oldRunner = await registerRunner(oldHost.credential);
    const issueId = await createReviewIssue("eligibility");
    await request(`/api/issues/${issueId}`, {
      method: "PATCH",
      body: { assigneeHumanId: adminHumanId },
      cookie: adminCookie,
    });

    const oldState = await request(`/api/issues/${issueId}/review-preflight`, {
      cookie: adminCookie,
    });
    const oldParsed = ReviewPreflightStateResponse.parse(await oldState.json());
    const oldOption = oldParsed.runners.find((runner) => runner.id === oldRunner.id);
    expect(oldOption?.eligible).toBe(false);
    expect(oldOption?.reasons.map((reason) => reason.code)).toContain("review_support_missing");
    await expectProblem(
      await createPreflight(issueId, oldRunner.id, {
        runnerId: oldRunner.id,
        target: { kind: "manual", base: "main", head: "feature" },
      }),
      409,
      "review_capability_unsupported",
    );
    expect(await runnerCommandCount(oldRunner.id)).toBe(0);
    expect(await preflightCount(issueId)).toBe(0);

    // A teammate with Contribute access who owns a Run can preview only when
    // they are also the assignee; the owner and assignee checks are distinct.
    const teammate = await insertHuman(`${randomUUID()}@example.com`);
    const teammateCookie = await addMember(teammate.id, "contribute");
    const [teammateAgent] = await database.db
      .insert(agents)
      .values({ id: randomUUID(), humanId: teammate.id, name: `teammate-agent-${randomUUID()}` })
      .returning();
    const ownHost = await enrollHost(teammateCookie, "teammate-host");
    const ownRunner = await registerRunner(ownHost.credential, {
      agentId: teammateAgent!.id,
      catalog: capableCatalog,
    });
    const wrongRunner = await createPreflight(
      issueId,
      oldRunner.id,
      { runnerId: oldRunner.id, target: { kind: "manual", base: "main", head: "feature" } },
      teammateCookie,
    );
    await expectProblem(wrongRunner, 403, "runner_forbidden");

    const notAssignee = await request(`/api/issues/${issueId}/review-preflight`, {
      cookie: teammateCookie,
    });
    const notAssigneeParsed = ReviewPreflightStateResponse.parse(await notAssignee.json());
    const option = notAssigneeParsed.runners.find((runner) => runner.id === ownRunner.id);
    expect(option?.eligible).toBe(false);
    expect(option?.reasons.map((reason) => reason.code)).toContain("not_assignee");
    await expectProblem(
      await createPreflight(
        issueId,
        ownRunner.id,
        { runnerId: ownRunner.id, target: { kind: "manual", base: "main", head: "feature" } },
        teammateCookie,
      ),
      409,
      "review_not_eligible",
    );

    // Unassigning makes the same contributor owner eligible.
    const unassigned = await request(`/api/issues/${issueId}`, {
      method: "PATCH",
      body: { assigneeHumanId: null },
      cookie: adminCookie,
    });
    expect(unassigned.status).toBe(200);
    const created = await createPreflight(
      issueId,
      ownRunner.id,
      { runnerId: ownRunner.id, target: { kind: "manual", base: "main", head: "feature" } },
      teammateCookie,
    );
    expect(created.status).toBe(201);
    expect(await runnerCommandCount(ownRunner.id)).toBe(1);
  });

  it("re-checks Runner agent ownership at preview and confirmation", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential, { catalog: capableCatalog });
    const issueId = await createReviewIssue("agent-owner");
    const preflight = await resolvedPreflight(issueId, {
      id: runner.id,
      credential: host.credential,
    });
    const otherHuman = await insertHuman(`${randomUUID()}@example.com`);
    await database.db
      .update(agents)
      .set({ humanId: otherHuman.id })
      .where(eq(agents.id, defaultAgentId));

    const stateResponse = await request(`/api/issues/${issueId}/review-preflight`, {
      cookie: adminCookie,
    });
    const state = ReviewPreflightStateResponse.parse(await stateResponse.json());
    const option = state.runners.find((candidate) => candidate.id === runner.id);
    expect(option?.eligible).toBe(false);
    expect(option?.reasons.map((reason) => reason.code)).toContain("agent_unavailable");
    expect(state.eligibility.eligible).toBe(true);

    await expectProblem(
      await confirmPreflight(issueId, preflight.id, {
        runnerId: runner.id,
        reviewVisitId: preflight.reviewVisitId,
        requirementsRevisionId: preflight.requirementsRevisionId,
        baseCommit: BASE,
        headCommit: HEAD,
      }),
      404,
      "agent_not_found",
    );
    await expectProblem(
      await createPreflight(issueId, runner.id, {
        runnerId: runner.id,
        target: { kind: "manual", base: "main", head: "feature" },
      }),
      404,
      "agent_not_found",
    );
    expect(await preflightCount(issueId)).toBe(1);
  });
});

describe("review preflight preview and confirmation (#407)", () => {
  it("stores a durable resolve command and binds the confirmation to the exact pair", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential, { catalog: capableCatalog });
    const issueId = await createReviewIssue("preview");
    const visit = await openVisit(issueId);

    const created = await createPreflight(issueId, runner.id, {
      runnerId: runner.id,
      target: { kind: "manual", base: "main", head: "feature" },
    });
    expect(created.status).toBe(201);
    const pending = ReviewPreflight.parse(await created.json());
    expect(pending).toMatchObject({
      issueId,
      runnerId: runner.id,
      reviewVisitId: visit.id,
      requirementsRevisionId: visit.requirementsRevisionId,
      source: "manual",
      state: "pending",
      baseInput: "main",
      headInput: "feature",
      baseCommit: null,
      headCommit: null,
      fileCount: null,
      confirmation: null,
    });

    const commands = await database.db
      .select()
      .from(runnerCommands)
      .where(eq(runnerCommands.runnerId, runner.id));
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      kind: "resolve_review_target",
      dispatchId: null,
      dispatchAttemptId: null,
      payload: { preflightId: pending.id, issueId, base: "main", head: "feature" },
    });
    await expectProblem(
      await createPreflight(issueId, runner.id, {
        runnerId: runner.id,
        target: { kind: "manual", base: "main", head: "feature" },
      }),
      409,
      "review_preflight_conflict",
    );
    await expectProblem(
      await confirmPreflight(issueId, pending.id, {
        runnerId: runner.id,
        reviewVisitId: visit.id,
        requirementsRevisionId: visit.requirementsRevisionId,
        baseCommit: BASE,
        headCommit: HEAD,
      }),
      409,
      "review_preflight_pending",
    );

    // Another Runner host cannot settle this preflight.
    const otherHost = await enrollHost(adminCookie, "other-host");
    const otherRunner = await registerRunner(otherHost.credential, { catalog: capableCatalog });
    await expectProblem(
      await reportResult(otherRunner.id, pending.id, otherHost.credential, {
        state: "resolved",
        baseCommit: BASE,
        headCommit: HEAD,
        fileCount: 1,
        additions: 1,
        deletions: 0,
        files: [],
      }),
      404,
      "review_preflight_not_found",
    );
    await expectProblem(
      await reportResult(runner.id, pending.id, "", {
        state: "resolved",
        baseCommit: BASE,
        headCommit: HEAD,
        fileCount: 1,
        additions: 1,
        deletions: 0,
        files: [],
      }),
      401,
      "invalid_credential",
    );

    const resultBody = {
      state: "resolved",
      baseCommit: BASE,
      headCommit: HEAD,
      fileCount: 250,
      additions: 10,
      deletions: 4,
      files: [
        { path: "src/a.txt", status: "modified", additions: 10, deletions: 4, binary: false },
      ],
    };
    const reported = await reportResult(runner.id, pending.id, host.credential, resultBody);
    expect(reported.status).toBe(200);
    const resolved = ReviewPreflight.parse(await reported.json());
    expect(resolved).toMatchObject({
      state: "resolved",
      baseCommit: BASE,
      headCommit: HEAD,
      fileCount: 250,
      additions: 10,
      deletions: 4,
      filesTruncated: true,
      failureReason: null,
      confirmation: null,
    });
    expect(resolved.files).toHaveLength(1);
    // Repeating the same result is idempotent; a conflicting result is refused.
    const repeated = await reportResult(runner.id, pending.id, host.credential, resultBody);
    expect(repeated.status).toBe(200);
    await expectProblem(
      await reportResult(runner.id, pending.id, host.credential, {
        ...resultBody,
        fileCount: 251,
      }),
      409,
      "review_preflight_conflict",
    );

    const wrongPair = await confirmPreflight(issueId, pending.id, {
      runnerId: runner.id,
      reviewVisitId: visit.id,
      requirementsRevisionId: visit.requirementsRevisionId,
      baseCommit: BASE,
      headCommit: OTHER,
    });
    await expectProblem(wrongPair, 409, "review_target_mismatch");
    const wrongRunner = await confirmPreflight(issueId, pending.id, {
      runnerId: otherRunner.id,
      reviewVisitId: visit.id,
      requirementsRevisionId: visit.requirementsRevisionId,
      baseCommit: BASE,
      headCommit: HEAD,
    });
    await expectProblem(wrongRunner, 404, "review_preflight_not_found");
    const wrongVisit = await confirmPreflight(issueId, pending.id, {
      runnerId: runner.id,
      reviewVisitId: randomUUID(),
      requirementsRevisionId: visit.requirementsRevisionId,
      baseCommit: BASE,
      headCommit: HEAD,
    });
    await expectProblem(wrongVisit, 409, "review_confirmation_obsolete");

    const confirmedResponse = await confirmPreflight(issueId, pending.id, {
      runnerId: runner.id,
      reviewVisitId: visit.id,
      requirementsRevisionId: visit.requirementsRevisionId,
      baseCommit: BASE,
      headCommit: HEAD,
    });
    expect(confirmedResponse.status).toBe(200);
    const confirmed = ReviewTargetConfirmation.parse(await confirmedResponse.json());
    expect(confirmed).toMatchObject({
      preflightId: pending.id,
      issueId,
      runnerId: runner.id,
      reviewVisitId: visit.id,
      requirementsRevisionId: visit.requirementsRevisionId,
      baseCommit: BASE,
      headCommit: HEAD,
      confirmedByHumanId: adminHumanId,
    });
    const repeatConfirm = await confirmPreflight(issueId, pending.id, {
      runnerId: runner.id,
      reviewVisitId: visit.id,
      requirementsRevisionId: visit.requirementsRevisionId,
      baseCommit: BASE,
      headCommit: HEAD,
    });
    expect(repeatConfirm.status).toBe(200);
    expect(ReviewTargetConfirmation.parse(await repeatConfirm.json()).id).toBe(confirmed.id);

    const [stored] = await database.db
      .select()
      .from(reviewPreflightConfirmations)
      .where(eq(reviewPreflightConfirmations.preflightId, pending.id));
    expect(stored).toMatchObject({
      confirmedByHumanId: adminHumanId,
      baseCommit: BASE,
      headCommit: HEAD,
    });
  });

  it("previews a captured handoff pair and refuses unavailable handoffs", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential, { catalog: capableCatalog });
    const issueId = await createReviewIssue("handoff");
    const visit = await openVisit(issueId);
    const missing = await createPreflight(issueId, runner.id, {
      runnerId: runner.id,
      target: { kind: "handoff" },
    });
    await expectProblem(missing, 409, "review_target_unavailable");

    await database.db.insert(issueReviewHandoffs).values({
      id: randomUUID(),
      visitId: visit.id,
      state: "captured",
      baseCommit: BASE,
      headCommit: HEAD,
    });
    const created = await createPreflight(issueId, runner.id, {
      runnerId: runner.id,
      target: { kind: "handoff" },
    });
    expect(created.status).toBe(201);
    const preflight = ReviewPreflight.parse(await created.json());
    expect(preflight).toMatchObject({
      source: "handoff",
      baseInput: BASE,
      headInput: HEAD,
      state: "pending",
    });

    const failed = await reportResult(runner.id, preflight.id, host.credential, {
      state: "failed",
      reason: "base_not_ancestor",
    });
    expect(failed.status).toBe(200);
    const settled = ReviewPreflight.parse(await failed.json());
    expect(settled).toMatchObject({
      state: "failed",
      failureReason: "base_not_ancestor",
      baseCommit: null,
      headCommit: null,
      files: [],
    });
    expect(settled.failureMessage).toContain("ancestor");
    await expectProblem(
      await confirmPreflight(issueId, preflight.id, {
        runnerId: runner.id,
        reviewVisitId: visit.id,
        requirementsRevisionId: visit.requirementsRevisionId,
        baseCommit: BASE,
        headCommit: HEAD,
      }),
      409,
      "review_preflight_failed",
    );
  });

  it("allows fresh preview and confirmation in the same visit after a requirements edit", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential, { catalog: capableCatalog });
    const issueId = await createReviewIssue("obsolete");
    const preflight = await resolvedPreflight(issueId, {
      id: runner.id,
      credential: host.credential,
    });
    const visit = await openVisit(issueId);

    const edited = await request(`/api/issues/${issueId}`, {
      method: "PATCH",
      body: { title: `changed-${randomUUID()}` },
      cookie: adminCookie,
    });
    expect(edited.status).toBe(200);
    const changedState = await request(`/api/issues/${issueId}/review-preflight`, {
      cookie: adminCookie,
    });
    const parsed = ReviewPreflightStateResponse.parse(await changedState.json());
    expect(parsed.openVisit?.id).toBe(visit.id);
    expect(parsed.openVisit?.requirementsRevisionId).toBe(visit.requirementsRevisionId);
    expect(parsed.openVisit?.requirementsChanged).toBe(true);
    expect(parsed.openVisit?.currentRequirementsRevisionId).not.toBe(visit.requirementsRevisionId);
    const latestRevisionId = parsed.openVisit?.currentRequirementsRevisionId;
    expect(latestRevisionId).toBeTruthy();
    // The visit stays open and eligible; only the old preview is obsolete.
    expect(parsed.eligibility.eligible).toBe(true);
    expect(parsed.preflights.find((item) => item.id === preflight.id)?.confirmation).toBeNull();
    await expectProblem(
      await confirmPreflight(issueId, preflight.id, {
        runnerId: runner.id,
        reviewVisitId: visit.id,
        requirementsRevisionId: visit.requirementsRevisionId,
        baseCommit: BASE,
        headCommit: HEAD,
      }),
      409,
      "review_confirmation_obsolete",
    );
    await expectProblem(
      await confirmPreflight(issueId, preflight.id, {
        runnerId: runner.id,
        reviewVisitId: visit.id,
        requirementsRevisionId: latestRevisionId!,
        baseCommit: BASE,
        headCommit: HEAD,
      }),
      409,
      "review_confirmation_obsolete",
    );

    // A fresh preview in the SAME visit binds the new latest requirements
    // revision and can be confirmed, while the old preview stays obsolete.
    const fresh = await resolvedPreflight(issueId, {
      id: runner.id,
      credential: host.credential,
    });
    expect(fresh.id).not.toBe(preflight.id);
    expect(fresh.reviewVisitId).toBe(visit.id);
    expect(fresh.requirementsRevisionId).toBe(latestRevisionId);
    expect(fresh.requirementsRevisionId).not.toBe(visit.requirementsRevisionId);
    const confirmedResponse = await confirmPreflight(issueId, fresh.id, {
      runnerId: runner.id,
      reviewVisitId: visit.id,
      requirementsRevisionId: fresh.requirementsRevisionId,
      baseCommit: BASE,
      headCommit: HEAD,
    });
    expect(confirmedResponse.status).toBe(200);
    expect(ReviewTargetConfirmation.parse(await confirmedResponse.json())).toMatchObject({
      preflightId: fresh.id,
      reviewVisitId: visit.id,
      requirementsRevisionId: fresh.requirementsRevisionId,
    });

    const afterConfirm = await request(`/api/issues/${issueId}/review-preflight`, {
      cookie: adminCookie,
    });
    const refreshedState = ReviewPreflightStateResponse.parse(await afterConfirm.json());
    expect(
      refreshedState.preflights.find((item) => item.id === fresh.id)?.confirmation,
    ).not.toBeNull();
    expect(
      refreshedState.preflights.find((item) => item.id === preflight.id)?.confirmation,
    ).toBeNull();
    await expectProblem(
      await confirmPreflight(issueId, preflight.id, {
        runnerId: runner.id,
        reviewVisitId: visit.id,
        requirementsRevisionId: visit.requirementsRevisionId,
        baseCommit: BASE,
        headCommit: HEAD,
      }),
      409,
      "review_confirmation_obsolete",
    );

    // A new Review visit also makes the fresh confirmation obsolete.
    const toTodo = await request(`/api/issues/${issueId}`, {
      method: "PATCH",
      body: { status: "todo" },
      cookie: adminCookie,
    });
    expect(toTodo.status).toBe(200);
    const back = await request(`/api/issues/${issueId}`, {
      method: "PATCH",
      body: { status: "review" },
      cookie: adminCookie,
    });
    expect(back.status).toBe(200);
    const newVisit = await openVisit(issueId);
    expect(newVisit.id).not.toBe(visit.id);
    await expectProblem(
      await confirmPreflight(issueId, fresh.id, {
        runnerId: runner.id,
        reviewVisitId: visit.id,
        requirementsRevisionId: fresh.requirementsRevisionId,
        baseCommit: BASE,
        headCommit: HEAD,
      }),
      409,
      "review_confirmation_obsolete",
    );
    await expectProblem(
      await confirmPreflight(issueId, fresh.id, {
        runnerId: runner.id,
        reviewVisitId: newVisit.id,
        requirementsRevisionId: fresh.requirementsRevisionId,
        baseCommit: BASE,
        headCommit: HEAD,
      }),
      409,
      "review_confirmation_obsolete",
    );
  });

  it("enforces database constraints and immutable evidence rows", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential, { catalog: capableCatalog });
    const issueId = await createReviewIssue("constraints");
    const visit = await openVisit(issueId);
    const revisionId = visit.requirementsRevisionId;

    // A pending row must be clean; commit ids must be full lowercase hex.
    await expect(
      database.db.insert(reviewPreflights).values({
        id: randomUUID(),
        workspaceId,
        projectId,
        issueId,
        reviewVisitId: visit.id,
        requirementsRevisionId: revisionId,
        runnerId: runner.id,
        requestedByHumanId: adminHumanId,
        source: "manual",
        state: "resolved",
        baseInput: "main",
        headInput: "feature",
      }),
    ).rejects.toThrow(/Failed query: insert into "review_preflights"/);
    await expect(
      database.db.insert(reviewPreflights).values({
        id: randomUUID(),
        workspaceId,
        projectId,
        issueId,
        reviewVisitId: visit.id,
        requirementsRevisionId: revisionId,
        runnerId: runner.id,
        requestedByHumanId: adminHumanId,
        source: "manual",
        state: "resolved",
        baseInput: "main",
        headInput: "feature",
        baseCommit: "not-a-sha",
        headCommit: HEAD,
        fileCount: 1,
        additions: 1,
        deletions: 0,
        files: [],
        resolvedAt: new Date(),
      }),
    ).rejects.toThrow(/Failed query: insert into "review_preflights"/);
    // The preflight must match the active visit and requirements revision.
    const otherRevision = one(
      await database.db
        .select()
        .from(issueRequirementsRevisions)
        .where(eq(issueRequirementsRevisions.issueId, issueId)),
    );
    await expect(
      database.db.insert(reviewPreflights).values({
        id: randomUUID(),
        workspaceId,
        projectId,
        issueId,
        reviewVisitId: visit.id,
        requirementsRevisionId: otherRevision.id === revisionId ? randomUUID() : otherRevision.id,
        runnerId: runner.id,
        requestedByHumanId: adminHumanId,
        source: "manual",
        state: "pending",
        baseInput: "main",
        headInput: "feature",
      }),
    ).rejects.toThrow(/Failed query: insert into "review_preflights"/);

    const preflight = await resolvedPreflight(issueId, {
      id: runner.id,
      credential: host.credential,
    });
    const [row] = await database.db
      .select()
      .from(reviewPreflights)
      .where(eq(reviewPreflights.id, preflight.id));
    // Settled evidence and its request identity are immutable.
    await expect(
      database.db
        .update(reviewPreflights)
        .set({ headCommit: OTHER })
        .where(eq(reviewPreflights.id, preflight.id)),
    ).rejects.toThrow(/Failed query: update "review_preflights"/);
    await expect(
      database.db
        .update(reviewPreflights)
        .set({ baseInput: "other" })
        .where(eq(reviewPreflights.id, preflight.id)),
    ).rejects.toThrow(/Failed query: update "review_preflights"/);
    expect(row?.state).toBe("resolved");

    // A confirmation must match the resolved preflight pair, Runner, visit,
    // requirements revision and issue, and cannot be updated.
    const confirmationId = randomUUID();
    const confirmationValues = {
      id: confirmationId,
      preflightId: preflight.id,
      workspaceId,
      projectId,
      issueId,
      reviewVisitId: visit.id,
      requirementsRevisionId: revisionId,
      runnerId: runner.id,
      confirmedByHumanId: adminHumanId,
      baseCommit: BASE,
      headCommit: HEAD,
    };
    await expect(
      database.db
        .insert(reviewPreflightConfirmations)
        .values({ ...confirmationValues, headCommit: OTHER }),
    ).rejects.toThrow(/Failed query: insert into "review_preflight_confirmations"/);
    await expect(
      database.db
        .insert(reviewPreflightConfirmations)
        .values({ ...confirmationValues, runnerId: randomUUID() }),
    ).rejects.toThrow(/Failed query: insert into "review_preflight_confirmations"/);
    await database.db.insert(reviewPreflightConfirmations).values(confirmationValues);
    await expect(
      database.db
        .update(reviewPreflightConfirmations)
        .set({ baseCommit: OTHER })
        .where(eq(reviewPreflightConfirmations.id, confirmationId)),
    ).rejects.toThrow(/Failed query: update "review_preflight_confirmations"/);

    // Resolve commands carry no dispatch ids and must include explicit targets.
    await expect(
      database.db.insert(runnerCommands).values({
        id: randomUUID(),
        runnerId: runner.id,
        seq: 999,
        kind: "resolve_review_target",
        payload: { preflightId: preflight.id, issueId, base: "main", head: "feature" },
        dispatchId: randomUUID(),
        dispatchAttemptId: randomUUID(),
        createdAt: sql`statement_timestamp()`,
        expiresAt: sql`statement_timestamp() + interval '1 hour'`,
      }),
    ).rejects.toThrow(/Failed query: insert into "runner_commands"/);
    await expect(
      database.db.insert(runnerCommands).values({
        id: randomUUID(),
        runnerId: runner.id,
        seq: 1000,
        kind: "resolve_review_target",
        payload: { preflightId: preflight.id, issueId, base: "", head: "feature" },
        createdAt: sql`statement_timestamp()`,
        expiresAt: sql`statement_timestamp() + interval '1 hour'`,
      }),
    ).rejects.toThrow(/Failed query: insert into "runner_commands"/);

    // The DB trigger binds the latest requirements revision independently of
    // the immutable visit entry snapshot: after an edit, the old snapshot is
    // refused while the latest revision is accepted in the same open visit.
    const editedIssueId = await createReviewIssue("constraints-latest");
    const editedVisit = await openVisit(editedIssueId);
    const edit = await request(`/api/issues/${editedIssueId}`, {
      method: "PATCH",
      body: { title: `edited-${randomUUID()}` },
      cookie: adminCookie,
    });
    expect(edit.status).toBe(200);
    const editedStateResponse = await request(`/api/issues/${editedIssueId}/review-preflight`, {
      cookie: adminCookie,
    });
    const editedState = ReviewPreflightStateResponse.parse(await editedStateResponse.json());
    const latestRevisionId = editedState.openVisit?.currentRequirementsRevisionId;
    expect(latestRevisionId).toBeTruthy();
    expect(latestRevisionId).not.toBe(editedVisit.requirementsRevisionId);
    const latestPreflightId = randomUUID();
    await expect(
      database.db.insert(reviewPreflights).values({
        id: randomUUID(),
        workspaceId,
        projectId,
        issueId: editedIssueId,
        reviewVisitId: editedVisit.id,
        requirementsRevisionId: editedVisit.requirementsRevisionId,
        runnerId: runner.id,
        requestedByHumanId: adminHumanId,
        source: "manual",
        state: "pending",
        baseInput: "main",
        headInput: "feature",
      }),
    ).rejects.toThrow(/Failed query: insert into "review_preflights"/);
    await database.db.insert(reviewPreflights).values({
      id: latestPreflightId,
      workspaceId,
      projectId,
      issueId: editedIssueId,
      reviewVisitId: editedVisit.id,
      requirementsRevisionId: latestRevisionId!,
      runnerId: runner.id,
      requestedByHumanId: adminHumanId,
      source: "manual",
      state: "pending",
      baseInput: "main",
      headInput: "feature",
    });
  });
});

describe("review preflight trace, expiry and failure diagnostics (#407)", () => {
  it("conforms the real HTTP/Postgres lifecycle to the safe Spock trace", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential, { catalog: capableCatalog });
    const issueId = await createReviewIssue("trace");
    const trace = createTrace(await observePreflightTrace(issueId, runner.id));

    const created = await createPreflight(issueId, runner.id, {
      runnerId: runner.id,
      target: { kind: "manual", base: "main", head: "feature" },
    });
    expect(created.status).toBe(201);
    const pending = ReviewPreflight.parse(await created.json());
    trace.step("request_preview", await observePreflightTrace(issueId, runner.id));

    const resultBody = {
      state: "resolved" as const,
      baseCommit: BASE,
      headCommit: HEAD,
      fileCount: 2,
      additions: 7,
      deletions: 3,
      files: [
        {
          path: "src/a.txt",
          status: "modified" as const,
          additions: 5,
          deletions: 1,
          binary: false,
        },
      ],
    };
    const reported = await reportResult(runner.id, pending.id, host.credential, resultBody);
    expect(reported.status).toBe(200);
    await ackResolveCommands(runner.id, host.credential);
    trace.step("settle_resolved", await observePreflightTrace(issueId, runner.id));

    const confirmed = await confirmPreflight(issueId, pending.id, {
      runnerId: runner.id,
      reviewVisitId: pending.reviewVisitId,
      requirementsRevisionId: pending.requirementsRevisionId,
      baseCommit: BASE,
      headCommit: HEAD,
    });
    expect(confirmed.status).toBe(200);
    trace.step("confirm", await observePreflightTrace(issueId, runner.id));

    const edited = await request(`/api/issues/${issueId}`, {
      method: "PATCH",
      body: { title: `trace-edit-${randomUUID()}` },
      cookie: adminCookie,
    });
    expect(edited.status).toBe(200);
    trace.step("change_requirements", await observePreflightTrace(issueId, runner.id));

    const freshCreated = await createPreflight(issueId, runner.id, {
      runnerId: runner.id,
      target: { kind: "manual", base: "main", head: "feature" },
    });
    expect(freshCreated.status).toBe(201);
    const fresh = ReviewPreflight.parse(await freshCreated.json());
    trace.step("request_preview", await observePreflightTrace(issueId, runner.id));

    const freshReported = await reportResult(runner.id, fresh.id, host.credential, resultBody);
    expect(freshReported.status).toBe(200);
    await ackResolveCommands(runner.id, host.credential);
    trace.step("settle_resolved", await observePreflightTrace(issueId, runner.id));

    const freshConfirmed = await confirmPreflight(issueId, fresh.id, {
      runnerId: runner.id,
      reviewVisitId: fresh.reviewVisitId,
      requirementsRevisionId: fresh.requirementsRevisionId,
      baseCommit: BASE,
      headCommit: HEAD,
    });
    expect(freshConfirmed.status).toBe(200);
    trace.step("confirm", await observePreflightTrace(issueId, runner.id));

    await expect(trace).toConformTo("spec/review_preflight.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("settles an expired resolve command as failed and allows a fresh preflight retry", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential, { catalog: capableCatalog });
    const issueId = await createReviewIssue("expired");
    const created = await createPreflight(issueId, runner.id, {
      runnerId: runner.id,
      target: { kind: "manual", base: "main", head: "feature" },
    });
    expect(created.status).toBe(201);
    const pending = ReviewPreflight.parse(await created.json());
    await database.db
      .update(runnerCommands)
      .set({
        createdAt: sql`statement_timestamp() - interval '2 hours'`,
        expiresAt: sql`statement_timestamp() - interval '1 hour'`,
      })
      .where(
        and(
          eq(runnerCommands.runnerId, runner.id),
          eq(runnerCommands.kind, "resolve_review_target"),
        ),
      );

    const stateResponse = await request(`/api/issues/${issueId}/review-preflight`, {
      cookie: adminCookie,
    });
    const state = ReviewPreflightStateResponse.parse(await stateResponse.json());
    const expired = state.preflights.find((item) => item.id === pending.id);
    expect(expired).toMatchObject({
      state: "failed",
      failureReason: "command_expired",
      failureSide: null,
      failureMessage: "The Runner did not resolve this comparison before its command expired.",
    });
    await expectProblem(
      await confirmPreflight(issueId, pending.id, {
        runnerId: runner.id,
        reviewVisitId: pending.reviewVisitId,
        requirementsRevisionId: pending.requirementsRevisionId,
        baseCommit: BASE,
        headCommit: HEAD,
      }),
      409,
      "review_preflight_failed",
    );

    const retry = await createPreflight(issueId, runner.id, {
      runnerId: runner.id,
      target: { kind: "manual", base: "main", head: "feature" },
    });
    expect(retry.status).toBe(201);
    expect(await preflightCount(issueId)).toBe(2);
    expect(await runnerCommandCount(runner.id)).toBe(2);
  });

  it("identifies the refused side in a failed result's safe message", async () => {
    const host = await enrollHost(adminCookie);
    const runner = await registerRunner(host.credential, { catalog: capableCatalog });
    const issueId = await createReviewIssue("failure-side");
    const created = await createPreflight(issueId, runner.id, {
      runnerId: runner.id,
      target: { kind: "manual", base: "main", head: "feature" },
    });
    expect(created.status).toBe(201);
    const pending = ReviewPreflight.parse(await created.json());
    const failed = await reportResult(runner.id, pending.id, host.credential, {
      state: "failed",
      reason: "target_not_found",
      side: "base",
    });
    expect(failed.status).toBe(200);
    const settled = ReviewPreflight.parse(await failed.json());
    expect(settled).toMatchObject({
      state: "failed",
      failureReason: "target_not_found",
      failureSide: "base",
      failureMessage: "The base revision is not in this Runner's checkout.",
    });
    const repeated = await reportResult(runner.id, pending.id, host.credential, {
      state: "failed",
      reason: "target_not_found",
      side: "base",
    });
    expect(repeated.status).toBe(200);
    await expectProblem(
      await reportResult(runner.id, pending.id, host.credential, {
        state: "failed",
        reason: "target_not_found",
        side: "head",
      }),
      409,
      "review_preflight_conflict",
    );
  });
});
