/**
 * #410: durable immutable review reports, distinct termination reasons, the
 * history read API, retention and deduplicated notifications. The #408 live
 * fixture drives the real server over HTTP/Postgres; trusted Runner check
 * reports use the host credential and stay distinct from reviewer submissions.
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, desc, eq, inArray } from "drizzle-orm";
import { createTrace } from "vitest-spock";
import {
  browserSessions,
  humanNotificationPreferences,
  humans,
  issues,
  notifications,
  projectAccessGrants,
  projectActivity,
  reviewAttemptTerminations,
  reviewCheckReports,
  reviewReports,
  runnerCommands,
  runnerDispatches,
  workSessions,
  workspaceMemberships,
} from "../../db/schema.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { settleReviewAttempt } from "../work-sessions/index.ts";
import {
  field,
  headCommit,
  LiveRunnerWorld,
  list,
  recordOf,
  str,
  type LiveCheckout,
  type LiveEnrollment,
  type LiveReviewAttempt,
} from "./live-runner-fixture.ts";

let world: LiveRunnerWorld;
let enrollment: LiveEnrollment;
let runnerId: string;
let checkout: LiveCheckout;
let baseSha: string;
let headSha: string;

beforeAll(async () => {
  world = await LiveRunnerWorld.start();
  enrollment = await world.enroll("report-host");
  runnerId = await world.registerRunner(enrollment.credential);
  checkout = await world.checkout("report");
  baseSha = headCommit(checkout);
  headSha = await world.commit(checkout, "change.txt", "review me\n");
}, 180_000);

afterAll(async () => {
  await world.close();
});

interface LiveHuman {
  readonly id: string;
  readonly cookie: string;
}

async function createHuman(
  tag: string,
  options: { deactivated?: boolean } = {},
): Promise<LiveHuman> {
  const id = randomUUID();
  const suffix = randomUUID().slice(0, 8);
  const email = `${tag}-${suffix}@example.com`;
  const handle = `${tag}-${suffix}`.toLowerCase();
  await world.database.db.insert(humans).values({
    id,
    email,
    handle,
    displayName: `${tag} ${suffix}`,
    passwordHash: "unused-password-hash",
    ...(options.deactivated ? { deactivatedAt: new Date() } : {}),
  });
  const rawToken = randomUUID();
  await world.database.db.insert(browserSessions).values({
    id: randomUUID(),
    humanId: id,
    tokenHash: tokenHash(rawToken),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  return { id, cookie: `orrery_session=${rawToken}` };
}

async function createShared(tag: string): Promise<{ workspaceId: string; projectId: string }> {
  const workspace = await world.api("/api/workspaces", {
    method: "POST",
    cookie: world.cookie,
    body: { name: `shared-${tag}-${randomUUID().slice(0, 6)}` },
  });
  expect(workspace.status).toBe(201);
  const workspaceId = str(field(workspace.body, "id"));
  const project = await world.api(`/api/workspaces/${workspaceId}/projects`, {
    method: "POST",
    cookie: world.cookie,
    body: { name: `project-${tag}`, key: `SH${randomUUID().slice(0, 5).toUpperCase()}` },
  });
  expect(project.status).toBe(201);
  return { workspaceId, projectId: str(field(project.body, "id")) };
}

async function addSharedMember(
  workspaceId: string,
  projectId: string,
  humanId: string,
  level: "read" | "contribute" = "read",
): Promise<void> {
  await world.database.db.insert(workspaceMemberships).values({
    id: randomUUID(),
    workspaceId,
    humanId,
    isOwner: false,
    canCreateProjects: false,
    canInviteMembers: false,
    canRemoveMembers: false,
    canManageMemberPermissions: false,
  });
  await world.database.db.insert(projectAccessGrants).values({
    id: randomUUID(),
    projectId,
    humanId,
    level,
    grantedByHumanId: world.adminHumanId,
  });
}

async function registerRunnerOn(workspaceId: string, projectId: string): Promise<string> {
  const response = await world.api("/api/runners/register", {
    method: "POST",
    token: enrollment.credential,
    body: {
      workspaceId,
      projectId,
      agentId: world.agentId,
      repoFingerprint: createHash("sha256").update("live-runner-fixture").digest("hex"),
      capabilities: [],
    },
  });
  expect(response.status).toBe(201);
  return str(field(response.body, "id"));
}

async function createIssueIn(projectId: string, title = "review"): Promise<string> {
  const issue = await world.api(`/api/projects/${projectId}/issues`, {
    method: "POST",
    cookie: world.cookie,
    body: { title: `${title}-${randomUUID().slice(0, 8)}` },
  });
  expect(issue.status).toBe(201);
  return str(field(issue.body, "id"));
}

async function moveToReviewIn(projectId: string, issueId: string): Promise<void> {
  const moved = await world.api(`/api/issues/${issueId}`, {
    method: "PATCH",
    cookie: world.cookie,
    body: { status: "review" },
  });
  expect(moved.status).toBe(200);
}

async function seedAttempt(
  issueId: string,
  options: { runner?: string; mode?: "inspect" | "verify"; checkIds?: string[] } = {},
): Promise<LiveReviewAttempt> {
  const mode = options.mode ?? "inspect";
  return world.seedReviewAttempt(issueId, options.runner ?? runnerId, {
    baseSha,
    headSha,
    mode,
    checkIds: options.checkIds ?? (mode === "verify" ? ["unit"] : []),
  });
}

const finding = (overrides: Record<string, unknown> = {}) => ({
  id: "blocker-1",
  severity: "blocker",
  evidence: "The report path drops the snapshot.",
  suggestedAction: "Freeze the snapshot in the report row.",
  path: "apps/server/review.ts",
  line: 12,
  ...overrides,
});

const reportBody = (overrides: Record<string, unknown> = {}) => ({
  recommendation: "request_changes",
  summary: "One blocker remains before approval.",
  limitations: [],
  findings: [finding()],
  ...overrides,
});

async function submitReport(
  token: string,
  issueId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  return world.api(`/api/issues/${issueId}/work-sessions/report`, {
    method: "POST",
    token,
    body,
  });
}

async function reportsOf(issueId: string, cookie = world.cookie) {
  return world.api(`/api/issues/${issueId}/review-reports`, { cookie });
}

async function attemptsOf(issueId: string, cookie = world.cookie) {
  return world.api(`/api/issues/${issueId}/review-attempts`, { cookie });
}

async function hostChecks(
  dispatchId: string,
  checks: readonly Record<string, unknown>[],
  options: { token?: string; runner?: string } = {},
) {
  return world.api(
    `/api/runners/${options.runner ?? runnerId}/dispatches/${dispatchId}/review-checks`,
    {
      method: "POST",
      token: options.token ?? enrollment.credential,
      body: { checks },
    },
  );
}

async function hostReviewStatus(dispatchId: string, options: { runner?: string } = {}) {
  return world.api(
    `/api/runners/${options.runner ?? runnerId}/dispatches/${dispatchId}/review-status`,
    { token: enrollment.credential },
  );
}

async function notificationsFor(humanId: string, issueId: string) {
  return world.database.db
    .select()
    .from(notifications)
    .where(and(eq(notifications.humanId, humanId), eq(notifications.issueId, issueId)));
}

async function activitiesFor(issueId: string) {
  return world.database.db
    .select()
    .from(projectActivity)
    .where(eq(projectActivity.issueId, issueId));
}

function terminationsOf(dispatchId: string) {
  return world.database.db
    .select()
    .from(reviewAttemptTerminations)
    .where(eq(reviewAttemptTerminations.dispatchId, dispatchId));
}

function reportsOfAttempt(dispatchId: string) {
  return world.database.db
    .select()
    .from(reviewReports)
    .where(eq(reviewReports.dispatchId, dispatchId));
}

const check = (overrides: Record<string, unknown> = {}) => ({
  id: "unit",
  label: "Unit tests",
  status: "passed",
  durationMs: 1000,
  timedOut: false,
  outputExceeded: false,
  processLimitExceeded: false,
  ...overrides,
});

/** Observed state for spec/review_report.spock (#410). */
async function observeReportTrace(issueId: string) {
  const [issue] = await world.database.db
    .select({ status: issues.status })
    .from(issues)
    .where(eq(issues.id, issueId));
  if (issue === undefined) throw new Error("the trace issue was not found");
  const [dispatch] = await world.database.db
    .select({
      id: runnerDispatches.id,
      state: runnerDispatches.state,
      purpose: runnerDispatches.purpose,
    })
    .from(runnerDispatches)
    .where(and(eq(runnerDispatches.issueId, issueId), eq(runnerDispatches.purpose, "review")))
    .orderBy(desc(runnerDispatches.createdAt), desc(runnerDispatches.id))
    .limit(1);
  const sessions = await world.database.db
    .select({ status: workSessions.status })
    .from(workSessions)
    .where(eq(workSessions.issueId, issueId));
  const live = sessions.some((row) => row.status === "active");
  const [report] = await world.database.db
    .select({
      recommendation: reviewReports.recommendation,
      findings: reviewReports.findings,
    })
    .from(reviewReports)
    .where(eq(reviewReports.issueId, issueId))
    .orderBy(desc(reviewReports.submittedAt))
    .limit(1);
  const [termination] = dispatch
    ? await world.database.db
        .select({ reason: reviewAttemptTerminations.reason })
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, dispatch.id))
        .limit(1)
    : [];
  const resultNotifications = await world.database.db
    .select({ id: notifications.id, humanId: notifications.humanId })
    .from(notifications)
    .where(and(eq(notifications.issueId, issueId), eq(notifications.kind, "review_result")));
  const perRecipient = new Map<string, number>();
  for (const row of resultNotifications) {
    perRecipient.set(row.humanId, (perRecipient.get(row.humanId) ?? 0) + 1);
  }
  const attemptState =
    report !== undefined
      ? "Reported"
      : termination !== undefined
        ? termination.reason === "failed"
          ? "Failed"
          : termination.reason === "cancelled"
            ? "Cancelled"
            : "Expired"
        : dispatch === undefined || dispatch.state === "pending"
          ? "Queued"
          : dispatch.state === "uncertain"
            ? "Uncertain"
            : live
              ? "Running"
              : "Failed";
  const recommendation =
    report === undefined
      ? "NoReport"
      : report.recommendation === "recommend_approval"
        ? "Approval"
        : report.recommendation === "request_changes"
          ? "Changes"
          : "Inconclusive";
  const terminationValue =
    termination === undefined
      ? "NoTermination"
      : termination.reason === "failed"
        ? "FailedReason"
        : termination.reason === "cancelled"
          ? "CancelledReason"
          : "ExpiredReason";
  const notificationCount = Math.max(0, ...perRecipient.values());
  return {
    attempt: attemptState,
    issue_status: issue.status === "todo" ? "Todo" : issue.status === "review" ? "Review" : "Done",
    session_active: live,
    report_exists: report !== undefined,
    recommendation,
    finding_present: report !== undefined && report.findings.length > 0,
    termination: terminationValue,
    notification:
      notificationCount === 0
        ? "NoNotification"
        : notificationCount === 1
          ? "NotifiedOnce"
          : "NotifiedTwice",
  };
}

async function conformReportTrace(trace: ReturnType<typeof createTrace>): Promise<void> {
  await expect(trace).toConformTo("spec/review_report.spock", {
    model: "review_enabled",
    requireAllFields: true,
  });
}

describe("durable review reports (#410)", () => {
  it("validates submissions, publishes one immutable report and reconciles the lost reply", async () => {
    const issueId = await createIssueIn(world.projectId, "publish");
    await moveToReviewIn(world.projectId, issueId);
    const attempt = await seedAttempt(issueId);

    const attemptsBefore = await attemptsOf(issueId);
    expect(attemptsBefore.status).toBe(200);
    expect(list(attemptsBefore.body)).toHaveLength(1);
    expect(field(list(attemptsBefore.body)[0], "state")).toBe("running");

    const invalidCases: Array<Record<string, unknown>> = [
      reportBody({ findings: [] }),
      reportBody({ recommendation: "inconclusive", findings: [] }),
      reportBody({ recommendation: "recommend_approval" }),
      reportBody({ findings: [finding(), finding({ path: "other.ts" })] }),
      reportBody({ findings: [finding({ path: undefined, line: 12 })] }),
      reportBody({ findings: [finding({ path: "/etc/passwd" })] }),
      reportBody({ findings: [finding({ path: "src/../secret.ts" })] }),
      reportBody({ limitations: ["x".repeat(501)] }),
      reportBody({
        findings: Array.from({ length: 51 }, (_, index) => finding({ id: `f-${index}` })),
      }),
    ];
    for (const body of invalidCases) {
      const rejected = await submitReport(attempt.reviewerToken, issueId, body);
      expect(rejected.status).toBe(400);
    }
    expect((await reportsOf(issueId)).body).toEqual([]);
    const [stillActive] = await world.database.db
      .select({ status: workSessions.status })
      .from(workSessions)
      .where(eq(workSessions.id, attempt.sessionId));
    expect(stillActive?.status).toBe("active");

    const marker = `marker-${randomUUID()}`;
    const submitted = await submitReport(attempt.reviewerToken, issueId, {
      ...reportBody({
        summary: `One blocker remains ${marker}.`,
        findings: [finding({ evidence: `Evidence ${marker}` })],
        limitations: ["Could not run the full browser suite."],
      }),
      observedChecks: [check({ id: "forged" })],
    });
    expect(submitted.status).toBe(201);
    const report = recordOf(submitted.body) ?? {};
    expect(field(report, "issueId")).toBe(issueId);
    expect(field(report, "dispatchId")).toBe(attempt.dispatchId);
    expect(field(report, "workSessionId")).toBe(attempt.sessionId);
    expect(field(report, "mode")).toBe("inspect");
    expect(field(report, "recommendation")).toBe("request_changes");
    expect(field(report, "testsNotRun")).toBe(true);
    expect(list(field(report, "observedChecks"))).toEqual([]);
    expect(field(report, "runnerChecksReported")).toBe(false);
    expect(list(field(report, "missingContent"))).toContain(
      "Tests not run: inspection mode does not execute repository code.",
    );
    const snapshot = recordOf(field(report, "snapshot")) ?? {};
    expect(field(snapshot, "baseSha")).toBe(attempt.baseSha);
    expect(field(snapshot, "headSha")).toBe(attempt.headSha);
    expect(field(snapshot, "reviewVisitId")).toBe(attempt.reviewVisitId);
    expect(field(snapshot, "requirementsRevisionId")).toBe(attempt.requirementsRevisionId);
    expect(field(snapshot, "discussionCutoffAt")).toBe(attempt.discussionCutoffAt);
    expect(field(snapshot, "reviewVisitSequence")).toBe(1);
    expect(field(snapshot, "requirementsRevision")).toBe(1);
    expect(typeof field(snapshot, "requirementsTitle")).toBe("string");
    expect(typeof field(snapshot, "requirementsBody")).toBe("string");
    const reviewer = recordOf(field(report, "reviewer")) ?? {};
    expect(field(reviewer, "agentId")).toBe(world.agentId);
    expect(typeof field(reviewer, "name")).toBe("string");
    const storedFindings = list(field(report, "findings"));
    expect(storedFindings).toHaveLength(1);
    expect(field(storedFindings[0], "link")).toBe(
      `#review-${str(field(report, "id"))}-finding-blocker-1`,
    );
    expect(field(storedFindings[0], "path")).toBe("apps/server/review.ts");
    expect(field(storedFindings[0], "line")).toBe(12);

    const [sessionRow] = await world.database.db
      .select({ status: workSessions.status, endedAt: workSessions.endedAt })
      .from(workSessions)
      .where(eq(workSessions.id, attempt.sessionId));
    expect(sessionRow?.status).toBe("completed");
    expect(sessionRow?.endedAt).not.toBeNull();
    expect(await world.issueStatus(issueId)).toBe("review");
    const [dispatchRow] = await world.database.db
      .select({
        state: runnerDispatches.state,
        needsHumanResolution: runnerDispatches.needsHumanResolution,
      })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, attempt.dispatchId));
    expect(dispatchRow?.state).toBe("ended");
    expect(dispatchRow?.needsHumanResolution).toBe(false);

    const listed = await reportsOf(issueId);
    expect(listed.status).toBe(200);
    expect(list(listed.body)).toHaveLength(1);
    expect(field(list(listed.body)[0], "id")).toBe(field(report, "id"));
    const attemptsAfter = await attemptsOf(issueId);
    const attemptAfter = recordOf(list(attemptsAfter.body)[0]) ?? {};
    expect(field(attemptAfter, "state")).toBe("reported");
    expect(field(attemptAfter, "recommendation")).toBe("request_changes");
    expect(field(attemptAfter, "reportId")).toBe(field(report, "id"));
    expect(field(attemptAfter, "terminationReason")).toBeNull();

    const activities = await activitiesFor(issueId);
    expect(activities.map((row) => row.type)).toContain("issue_review_report");
    const adminNotifications = await notificationsFor(world.adminHumanId, issueId);
    expect(adminNotifications).toHaveLength(1);
    expect(adminNotifications[0]?.kind).toBe("review_result");
    expect(adminNotifications[0]?.summary).toContain("Reviewer assessment: Request changes");
    expect(adminNotifications[0]?.summary).toContain("Tests not run (inspection)");
    expect(adminNotifications[0]?.summary).toContain("Reviewer disclosed 1 limitation");
    expect(adminNotifications[0]?.summary).not.toContain(marker);
    expect(adminNotifications[0]?.activityId).toBe(
      activities.find((row) => row.type === "issue_review_report")?.id,
    );

    // The reviewer credential is revoked and a retry cannot replace the report.
    const retry = await submitReport(
      attempt.reviewerToken,
      issueId,
      reportBody({ summary: "Second try." }),
    );
    expect(retry.status).toBe(401);
    expect((await reportsOf(issueId)).body).toHaveLength(1);
    expect(await notificationsFor(world.adminHumanId, issueId)).toHaveLength(1);

    // Lost reply: the Runner host can reconcile through review-status.
    const status = await hostReviewStatus(attempt.dispatchId);
    expect(status.status).toBe(200);
    expect(field(status.body, "state")).toBe("reported");
    expect(field(status.body, "terminationReason")).toBeNull();
    expect(field(recordOf(field(status.body, "report")), "id")).toBe(field(report, "id"));

    // Concurrent duplicate publication produces one report and one notification.
    const raceIssue = await createIssueIn(world.projectId, "race");
    await moveToReviewIn(world.projectId, raceIssue);
    const raceAttempt = await seedAttempt(raceIssue);
    const [first, second] = await Promise.all([
      submitReport(raceAttempt.reviewerToken, raceIssue, reportBody({ summary: "Race one." })),
      submitReport(raceAttempt.reviewerToken, raceIssue, reportBody({ summary: "Race two." })),
    ]);
    expect([first.status, second.status].filter((statusCode) => statusCode === 201)).toHaveLength(
      1,
    );
    expect([first.status, second.status].filter((statusCode) => statusCode !== 201)).toHaveLength(
      1,
    );
    expect((await reportsOf(raceIssue)).body).toHaveLength(1);
    expect(await notificationsFor(world.adminHumanId, raceIssue)).toHaveLength(1);
  });

  it("accepts MCP report submission and rejects unknown authority", async () => {
    const issueId = await createIssueIn(world.projectId, "mcp-report");
    await moveToReviewIn(world.projectId, issueId);
    const attempt = await seedAttempt(issueId);
    const call = await fetch(`${world.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${attempt.reviewerToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: randomUUID(),
        method: "tools/call",
        params: {
          name: "submit_review_report",
          arguments: {
            issueId,
            recommendation: "recommend_approval",
            summary: "Looks good.",
            limitations: [],
            findings: [],
          },
        },
      }),
    });
    const text = await call.text();
    const line = text
      .split("\n")
      .find((part) => part.startsWith("data: ") || part.trimStart().startsWith("{"));
    const payload = JSON.parse(line?.startsWith("data: ") ? line.slice(6) : (line ?? "{}"));
    const result = recordOf(field(recordOf(payload), "result"));
    expect(field(result, "isError")).not.toBe(true);
    const structured = recordOf(field(result, "structuredContent"));
    const report = recordOf(field(structured, "report"));
    expect(field(report, "recommendation")).toBe("recommend_approval");
    expect(field(report, "mode")).toBe("inspect");
    expect((await attemptsOf(issueId)).body).toHaveLength(1);
    expect(field(list((await attemptsOf(issueId)).body)[0], "state")).toBe("reported");

    // A general agent key has no review report authority over the same agent.
    const generalKey = await world.createAgentKey();
    const denied = await fetch(`${world.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${generalKey}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: randomUUID(),
        method: "tools/call",
        params: {
          name: "submit_review_report",
          arguments: {
            issueId,
            recommendation: "recommend_approval",
            summary: "Looks good.",
            limitations: [],
            findings: [],
          },
        },
      }),
    });
    const deniedText = await denied.text();
    expect(deniedText).toMatch(/isError|error|session_required|not_signed_in/);
  });

  it("keeps trusted runner-observed checks distinct and reports missing coverage", async () => {
    const issueId = await createIssueIn(world.projectId, "verify");
    await moveToReviewIn(world.projectId, issueId);
    const attempt = await seedAttempt(issueId, { mode: "verify", checkIds: ["unit", "e2e"] });
    expect(attempt.mode).toBe("verify");
    expect(attempt.checkIds).toEqual(["unit", "e2e"]);

    const rawMarker = `RAW-LOG-${randomUUID()}`;
    const checks = [
      check({ id: "unit", label: "Unit tests", status: "passed", durationMs: 1200 }),
      check({
        id: "e2e",
        label: "Browser tests",
        status: "skipped",
        durationMs: 0,
        skipReason: "service_unavailable",
        detail: "Browser service did not start.",
      }),
    ];
    // Unselected checks are refused; the trusted set cannot be widened.
    const extra = await hostChecks(attempt.dispatchId, [
      checks[0]!,
      check({ id: "late", label: "Not selected" }),
    ]);
    expect(extra.status).toBe(409);
    expect(field(extra.body, "code")).toBe("review_evidence_not_allowed");

    const reported = await hostChecks(attempt.dispatchId, [
      { ...checks[0], logs: rawMarker, secret: rawMarker },
      checks[1]!,
    ]);
    expect(reported.status).toBe(200);
    expect(field(reported.body, "runnerId")).toBe(runnerId);
    expect(list(field(reported.body, "checks"))).toHaveLength(2);
    expect(JSON.stringify(reported.body)).not.toContain(rawMarker);

    // Replaying the same observed outcomes is idempotent; different ones conflict.
    const replay = await hostChecks(attempt.dispatchId, checks);
    expect(replay.status).toBe(200);
    expect(field(replay.body, "reportedAt")).toBe(field(reported.body, "reportedAt"));
    const conflict = await hostChecks(attempt.dispatchId, [
      check({ id: "unit", status: "failed" }),
    ]);
    expect(conflict.status).toBe(409);
    expect(field(conflict.body, "code")).toBe("review_evidence_conflict");

    // The reviewer credential is not the trusted runner channel.
    const reviewerDenied = await hostChecks(attempt.dispatchId, checks, {
      token: attempt.reviewerToken,
    });
    expect([401, 403]).toContain(reviewerDenied.status);

    // Inspection mode never accepts runner-observed checks.
    const inspectIssue = await createIssueIn(world.projectId, "inspect-checks");
    await moveToReviewIn(world.projectId, inspectIssue);
    const inspectAttempt = await seedAttempt(inspectIssue, { mode: "inspect" });
    const inspectDenied = await hostChecks(inspectAttempt.dispatchId, checks);
    expect(inspectDenied.status).toBe(409);
    expect(field(inspectDenied.body, "code")).toBe("review_evidence_not_allowed");

    const submitted = await submitReport(attempt.reviewerToken, issueId, {
      ...reportBody({
        recommendation: "inconclusive",
        findings: [],
        limitations: ["Browser suite could not start."],
        summary: "Not enough evidence to approve.",
      }),
      observedChecks: [check({ id: "forged" })],
      runnerChecksReported: false,
    });
    expect(submitted.status).toBe(201);
    const report = recordOf(submitted.body) ?? {};
    expect(field(report, "mode")).toBe("verify");
    expect(field(report, "checkIds")).toEqual(["unit", "e2e"]);
    expect(field(report, "observedCheckRun")).toBeNull();
    expect(field(report, "testsNotRun")).toBe(false);
    expect(field(report, "runnerChecksReported")).toBe(true);
    const observed = list(field(report, "observedChecks"));
    expect(observed).toHaveLength(2);
    expect(field(observed[0], "id")).toBe("unit");
    expect(field(observed[1], "skipReason")).toBe("service_unavailable");
    expect(JSON.stringify(report)).not.toContain(rawMarker);
    expect(list(field(report, "missingContent"))).toContain("1 runner-observed check did not run.");

    const attemptState = recordOf(list((await attemptsOf(issueId)).body)[0]) ?? {};
    expect(field(attemptState, "state")).toBe("reported");
    expect(field(attemptState, "recommendation")).toBe("inconclusive");
    expect(field(attemptState, "terminationReason")).toBeNull();

    const warning = await notificationsFor(world.adminHumanId, issueId);
    expect(warning).toHaveLength(1);
    expect(warning[0]?.summary).toContain("Reviewer assessment: Inconclusive");
    expect(warning[0]?.summary).toContain("Runner-observed checks: 1 passed, 1 skipped");
    expect(warning[0]?.summary).toContain("Reviewer disclosed 1 limitation");

    const status = await hostReviewStatus(attempt.dispatchId);
    expect(status.status).toBe(200);
    expect(field(status.body, "state")).toBe("reported");
    expect(recordOf(field(status.body, "report"))).not.toBeNull();

    // Trusted evidence can no longer change after publication completed the attempt.
    const late = await hostChecks(attempt.dispatchId, [check({ id: "late" })]);
    expect(late.status).toBe(409);
    expect(field(late.body, "code")).toBe("dispatch_not_pending");
    const [storedChecks] = await world.database.db
      .select({ checks: reviewCheckReports.checks })
      .from(reviewCheckReports)
      .where(eq(reviewCheckReports.dispatchId, attempt.dispatchId));
    expect(storedChecks?.checks).toHaveLength(2);
  });

  it("releases a live review when an agent completes the issue without a report", async () => {
    const issueId = await createIssueIn(world.projectId, "complete-review");
    await moveToReviewIn(world.projectId, issueId);
    const attempt = await seedAttempt(issueId);
    const generalKey = await world.createAgentKey();
    const agentDone = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      token: generalKey,
      body: { status: "done" },
    });
    expect(agentDone.status).toBe(409);
    expect(await world.issueStatus(issueId)).toBe("review");
    const [activeSessionRow] = await world.database.db
      .select({ status: workSessions.status })
      .from(workSessions)
      .where(eq(workSessions.id, attempt.sessionId));
    expect(activeSessionRow?.status).toBe("active");
    const [activeDispatchRow] = await world.database.db
      .select({ state: runnerDispatches.state })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, attempt.dispatchId));
    expect(activeDispatchRow?.state).toBe("active");

    const done = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { status: "done" },
    });
    expect(done.status).toBe(200);
    expect(await world.issueStatus(issueId)).toBe("done");
    const [sessionRow] = await world.database.db
      .select({ status: workSessions.status })
      .from(workSessions)
      .where(eq(workSessions.id, attempt.sessionId));
    expect(sessionRow?.status).toBe("released");
    const [dispatchRow] = await world.database.db
      .select({ state: runnerDispatches.state })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, attempt.dispatchId));
    expect(dispatchRow?.state).toBe("ended");
    const attemptState = recordOf(list((await attemptsOf(issueId)).body)[0]) ?? {};
    expect(field(attemptState, "state")).toBe("cancelled");
    expect(field(attemptState, "terminationReason")).toBe("cancelled");
    expect((await reportsOf(issueId)).body).toEqual([]);
  });

  it("records failed, cancelled, expired, uncertain and queued attempts distinctly", async () => {
    // Failed: released without a report or a human stop request.
    const failedIssue = await createIssueIn(world.projectId, "failed");
    await moveToReviewIn(world.projectId, failedIssue);
    const failedAttempt = await seedAttempt(failedIssue);
    const release = await world.api(`/api/issues/${failedIssue}/work-sessions/stop`, {
      method: "POST",
      token: failedAttempt.supervisorToken,
      body: { sessionId: failedAttempt.sessionId, outcome: "released" },
    });
    expect(release.status).toBe(200);
    expect(await world.issueStatus(failedIssue)).toBe("review");
    const failedState = recordOf(list((await attemptsOf(failedIssue)).body)[0]) ?? {};
    expect(field(failedState, "state")).toBe("failed");
    expect(field(failedState, "terminationReason")).toBe("failed");
    expect(field(failedState, "recommendation")).toBeNull();
    expect((await activitiesFor(failedIssue)).map((row) => row.type)).toContain(
      "issue_review_failed",
    );
    const failedNotifications = await notificationsFor(world.adminHumanId, failedIssue);
    expect(failedNotifications).toHaveLength(1);
    expect(failedNotifications[0]?.summary).toContain(
      "failed without a report — no reviewer assessment was produced",
    );
    expect((await reportsOf(failedIssue)).body).toEqual([]);

    // Cancelled: #409's stop request ends the review immediately (no supervisor
    // release step is needed) and records one cancellation termination.
    const cancelledIssue = await createIssueIn(world.projectId, "cancelled");
    await moveToReviewIn(world.projectId, cancelledIssue);
    const cancelledAttempt = await seedAttempt(cancelledIssue);
    const stopRequest = await world.api(
      `/api/issues/${cancelledIssue}/work-sessions/stop-request`,
      {
        method: "POST",
        cookie: world.cookie,
        body: { reason: "Changed my mind" },
      },
    );
    expect(stopRequest.status).toBe(200);
    const cancelledRelease = await world.api(`/api/issues/${cancelledIssue}/work-sessions/stop`, {
      method: "POST",
      token: cancelledAttempt.supervisorToken,
      body: { sessionId: cancelledAttempt.sessionId, outcome: "released" },
    });
    expect(cancelledRelease.status).toBe(401);
    const cancelledState = recordOf(list((await attemptsOf(cancelledIssue)).body)[0]) ?? {};
    expect(field(cancelledState, "state")).toBe("cancelled");
    expect(field(cancelledState, "terminationReason")).toBe("cancelled");
    expect((await activitiesFor(cancelledIssue)).map((row) => row.type)).toContain(
      "issue_review_cancelled",
    );
    expect(
      (await notificationsFor(world.adminHumanId, cancelledIssue)).filter(
        (row) => row.kind === "review_result",
      ),
    ).toHaveLength(0);
    expect((await reportsOf(cancelledIssue)).body).toEqual([]);

    // Expired: lease lapses in database time and the sweep records the reason.
    const expiredIssue = await createIssueIn(world.projectId, "expired");
    await moveToReviewIn(world.projectId, expiredIssue);
    const expiredAttempt = await seedAttempt(expiredIssue);
    await world.database.sql`
      update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${expiredAttempt.sessionId}
    `;
    await world.sweepSessions();
    expect(await world.issueStatus(expiredIssue)).toBe("review");
    const expiredState = recordOf(list((await attemptsOf(expiredIssue)).body)[0]) ?? {};
    expect(field(expiredState, "state")).toBe("expired");
    expect(field(expiredState, "terminationReason")).toBe("expired");
    expect((await activitiesFor(expiredIssue)).map((row) => row.type)).toContain(
      "issue_review_expired",
    );
    const expiredNotifications = await notificationsFor(world.adminHumanId, expiredIssue);
    expect(expiredNotifications).toHaveLength(1);
    expect(expiredNotifications[0]?.summary).toContain(
      "expired without a report — no reviewer assessment was produced",
    );
    const expiredStatus = await hostReviewStatus(expiredAttempt.dispatchId);
    expect(expiredStatus.status).toBe(200);
    expect(field(expiredStatus.body, "state")).toBe("expired");
    expect(field(expiredStatus.body, "terminationReason")).toBe("expired");
    expect(field(expiredStatus.body, "report")).toBeNull();
    // A second sweep does not duplicate the notification or reason.
    await world.sweepSessions();
    expect(await notificationsFor(world.adminHumanId, expiredIssue)).toHaveLength(1);
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, expiredAttempt.dispatchId)),
    ).toHaveLength(1);

    // Uncertain stays unresolved rather than becoming a termination reason.
    const uncertainIssue = await createIssueIn(world.projectId, "uncertain");
    await moveToReviewIn(world.projectId, uncertainIssue);
    const uncertainAttempt = await seedAttempt(uncertainIssue);
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, uncertainAttempt.dispatchId));
    const uncertainState = recordOf(list((await attemptsOf(uncertainIssue)).body)[0]) ?? {};
    expect(field(uncertainState, "state")).toBe("uncertain");
    expect(field(uncertainState, "terminationReason")).toBeNull();
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, uncertainAttempt.dispatchId)),
    ).toHaveLength(0);

    // Automatic lease expiry does not settle an uncertain Dispatch either.
    await world.database.sql`
      update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${uncertainAttempt.sessionId}
    `;
    await world.sweepSessions();
    const [uncertainAfter] = await world.database.db
      .select({
        state: runnerDispatches.state,
        needsHumanResolution: runnerDispatches.needsHumanResolution,
      })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, uncertainAttempt.dispatchId));
    expect(uncertainAfter?.state).toBe("uncertain");
    expect(uncertainAfter?.needsHumanResolution).toBe(true);
    const uncertainAfterState = recordOf(list((await attemptsOf(uncertainIssue)).body)[0]) ?? {};
    expect(field(uncertainAfterState, "state")).toBe("uncertain");
    expect(field(uncertainAfterState, "terminationReason")).toBeNull();
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, uncertainAttempt.dispatchId)),
    ).toHaveLength(0);
    expect(
      (await notificationsFor(world.adminHumanId, uncertainIssue)).filter(
        (row) => row.kind === "review_result",
      ),
    ).toHaveLength(0);

    // Human resolution cannot complete a review without a report; release
    // records the cancelled termination and activity atomically.
    const unresolvedIssue = await createIssueIn(world.projectId, "resolve-review");
    await moveToReviewIn(world.projectId, unresolvedIssue);
    const unresolvedAttempt = await seedAttempt(unresolvedIssue);
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, unresolvedAttempt.dispatchId));
    const deniedComplete = await world.api(
      `/api/runners/dispatches/${unresolvedAttempt.dispatchId}/resolve`,
      { method: "POST", cookie: world.cookie, body: { outcome: "completed" } },
    );
    expect(deniedComplete.status).toBe(409);
    expect(field(deniedComplete.body, "code")).toBe("review_completion_forbidden");
    const [stillUncertain] = await world.database.db
      .select({
        state: runnerDispatches.state,
        needsHumanResolution: runnerDispatches.needsHumanResolution,
      })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, unresolvedAttempt.dispatchId));
    expect(stillUncertain?.state).toBe("uncertain");
    expect(stillUncertain?.needsHumanResolution).toBe(true);
    const resolved = await world.api(
      `/api/runners/dispatches/${unresolvedAttempt.dispatchId}/resolve`,
      { method: "POST", cookie: world.cookie, body: { outcome: "released" } },
    );
    expect(resolved.status).toBe(200);
    const resolvedState = recordOf(list((await attemptsOf(unresolvedIssue)).body)[0]) ?? {};
    expect(field(resolvedState, "state")).toBe("cancelled");
    expect(field(resolvedState, "terminationReason")).toBe("cancelled");
    expect((await activitiesFor(unresolvedIssue)).map((row) => row.type)).toContain(
      "issue_review_cancelled",
    );
    expect(
      (await notificationsFor(world.adminHumanId, unresolvedIssue)).filter(
        (row) => row.kind === "review_result",
      ),
    ).toHaveLength(0);
    const resolvedCancelCommands = await world.database.db
      .select({ kind: runnerCommands.kind, payload: runnerCommands.payload })
      .from(runnerCommands)
      .where(
        and(
          eq(runnerCommands.dispatchId, unresolvedAttempt.dispatchId),
          eq(runnerCommands.kind, "cancel"),
        ),
      );
    expect(resolvedCancelCommands).toHaveLength(1);
    expect(recordOf(resolvedCancelCommands[0]?.payload)?.reason).toBe("uncertain_resolved");

    // Queued: a pending review-purpose dispatch without an accepted session.
    const queuedIssue = await createIssueIn(world.projectId, "queued");
    await moveToReviewIn(world.projectId, queuedIssue);
    await world.database.db.insert(runnerDispatches).values({
      id: randomUUID(),
      runnerId,
      workspaceId: world.workspaceId,
      projectId: world.projectId,
      issueId: queuedIssue,
      requestedByHumanId: world.adminHumanId,
      agentId: world.agentId,
      dispatchAttemptId: randomUUID(),
      purpose: "review",
      state: "pending",
      createdAt: new Date(),
    });
    const queuedAttempts = list((await attemptsOf(queuedIssue)).body);
    expect(queuedAttempts).toHaveLength(1);
    expect(field(queuedAttempts[0], "state")).toBe("queued");
    expect(field(queuedAttempts[0], "baseSha")).toBeNull();
  });

  it("keeps report publication historical against interruption and rejects late reports", async () => {
    const publishedIssue = await createIssueIn(world.projectId, "published-then-interrupted");
    await moveToReviewIn(world.projectId, publishedIssue);
    const publishedAttempt = await seedAttempt(publishedIssue);
    const published = await submitReport(
      publishedAttempt.reviewerToken,
      publishedIssue,
      reportBody({}),
    );
    expect(published.status).toBe(201);

    // Interrupting Review after publication leaves the stored report untouched,
    // records no termination and fences the revoked reviewer credential.
    const interrupted = await world.api(`/api/issues/${publishedIssue}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { status: "todo" },
    });
    expect(interrupted.status).toBe(200);
    expect(await world.issueStatus(publishedIssue)).toBe("todo");
    expect(list((await reportsOf(publishedIssue)).body)).toHaveLength(1);
    const publishedState = recordOf(list((await attemptsOf(publishedIssue)).body)[0]) ?? {};
    expect(field(publishedState, "state")).toBe("reported");
    expect(field(publishedState, "terminationReason")).toBeNull();
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, publishedAttempt.dispatchId)),
    ).toHaveLength(0);
    const latePublished = await submitReport(
      publishedAttempt.reviewerToken,
      publishedIssue,
      reportBody({}),
    );
    expect(latePublished.status).toBe(401);

    // Cancelling first leaves no report and revokes the credential before a
    // late publication attempt can write anything.
    const cancelledIssue = await createIssueIn(world.projectId, "interrupted-then-report");
    await moveToReviewIn(world.projectId, cancelledIssue);
    const cancelledAttempt = await seedAttempt(cancelledIssue);
    const stopped = await world.api(`/api/issues/${cancelledIssue}/work-sessions/stop-request`, {
      method: "POST",
      cookie: world.cookie,
      body: { reason: "Cancel before report" },
    });
    expect(stopped.status).toBe(200);
    const late = await submitReport(cancelledAttempt.reviewerToken, cancelledIssue, reportBody({}));
    expect(late.status).toBe(401);
    expect(list((await reportsOf(cancelledIssue)).body)).toHaveLength(0);
    const terminated = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, cancelledAttempt.dispatchId));
    expect(terminated).toHaveLength(1);
    expect(terminated[0]?.reason).toBe("cancelled");
    expect(
      (await activitiesFor(cancelledIssue)).filter((row) => row.type === "issue_review_cancelled"),
    ).toHaveLength(1);
    expect(
      (await notificationsFor(world.adminHumanId, cancelledIssue)).filter(
        (row) => row.kind === "review_result",
      ),
    ).toHaveLength(0);
  });

  it("accepts 40- and 64-hex commit ids in a review report snapshot", async () => {
    const sha256Base = "1".repeat(64);
    const sha256Head = "2".repeat(64);
    const issueId = await createIssueIn(world.projectId, "sha256-report");
    await moveToReviewIn(world.projectId, issueId);
    const attempt = await world.seedReviewAttempt(issueId, runnerId, {
      baseSha: sha256Base,
      headSha: sha256Head,
    });
    expect(attempt.baseSha).toBe(sha256Base);
    expect(attempt.headSha).toBe(sha256Head);
    const submitted = await submitReport(attempt.reviewerToken, issueId, reportBody({}));
    expect(submitted.status).toBe(201);
    const report = recordOf(submitted.body) ?? {};
    const snapshot = recordOf(field(report, "snapshot")) ?? {};
    expect(field(snapshot, "baseSha")).toBe(sha256Base);
    expect(field(snapshot, "headSha")).toBe(sha256Head);
    const [stored] = await world.database.db
      .select({ baseSha: reviewReports.baseSha, headSha: reviewReports.headSha })
      .from(reviewReports)
      .where(eq(reviewReports.dispatchId, attempt.dispatchId));
    expect(stored?.baseSha).toBe(sha256Base);
    expect(stored?.headSha).toBe(sha256Head);
    const attemptState = recordOf(list((await attemptsOf(issueId)).body)[0]) ?? {};
    expect(field(attemptState, "baseSha")).toBe(sha256Base);
    expect(field(attemptState, "headSha")).toBe(sha256Head);
  });

  it("enforces storage immutability and report-required completion in Postgres", async () => {
    const issueId = await createIssueIn(world.projectId, "trigger");
    await moveToReviewIn(world.projectId, issueId);
    const attempt = await seedAttempt(issueId);

    await expect(
      world.database
        .sql`update work_sessions set status = 'completed' where id = ${attempt.sessionId}`,
    ).rejects.toThrow(/completed review session requires a review report/);

    const submitted = await submitReport(attempt.reviewerToken, issueId, reportBody({}));
    expect(submitted.status).toBe(201);
    const reportId = str(field(submitted.body, "id"));

    await expect(
      world.database.sql`update review_reports set summary = 'tampered' where id = ${reportId}`,
    ).rejects.toThrow(/review report is immutable/);
    await expect(
      world.database
        .sql`update review_attempt_contexts set mode = 'verify' where dispatch_id = ${attempt.dispatchId}`,
    ).rejects.toThrow(/review attempt context is immutable/);
    await expect(
      world.database
        .sql`update review_attempt_contexts set check_ids = array['other']::text[] where dispatch_id = ${attempt.dispatchId}`,
    ).rejects.toThrow(/review attempt context is immutable/);
    await expect(
      world.database
        .sql`update review_reports set check_ids = array['other']::text[] where id = ${reportId}`,
    ).rejects.toThrow(/review report is immutable/);

    const checkIssue = await createIssueIn(world.projectId, "check-trigger");
    await moveToReviewIn(world.projectId, checkIssue);
    const checkAttempt = await seedAttempt(checkIssue, { mode: "verify" });
    const checks = await hostChecks(checkAttempt.dispatchId, [check()]);
    expect(checks.status).toBe(200);
    await expect(
      world.database
        .sql`update review_check_reports set checks = '[]'::jsonb where dispatch_id = ${checkAttempt.dispatchId}`,
    ).rejects.toThrow(/review check report is immutable/);
    // The stored report freezes the trusted evidence snapshot.
    const published = await submitReport(checkAttempt.reviewerToken, checkIssue, reportBody({}));
    expect(published.status).toBe(201);
    expect(list(field(recordOf(published.body), "observedChecks"))).toHaveLength(1);
  });

  it("rejects duplicate raw check evidence and accepts each selected check once in Postgres", async () => {
    const issueId = await createIssueIn(world.projectId, "check-evidence-trigger");
    await moveToReviewIn(world.projectId, issueId);
    const attempt = await seedAttempt(issueId, {
      mode: "verify",
      checkIds: ["unit", "services"],
    });
    const insertChecks = (checks: readonly Record<string, unknown>[]) =>
      world.database.sql`
        insert into review_check_reports (
          id, dispatch_id, issue_id, work_session_id, runner_id, checks, reported_at
        ) values (
          ${randomUUID()}, ${attempt.dispatchId}, ${issueId}, ${attempt.sessionId}, ${runnerId},
          ${JSON.stringify(checks)}::jsonb, statement_timestamp()
        )
      `;

    // Count 2 and every id is selected, but "unit" is repeated and "services"
    // is omitted: the trigger must reject evidence that is not exact and unique.
    await expect(insertChecks([check(), check()])).rejects.toThrow(
      /review check report requires a live verify attempt and exactly its selected checks once/,
    );
    await insertChecks([check(), check({ id: "services", label: "Service tests" })]);
    const stored = await world.database.sql`
      select checks from review_check_reports where dispatch_id = ${attempt.dispatchId}
    `;
    expect(stored).toHaveLength(1);
  });

  it("notifies requester and live assignee once with metadata only, and respects lost access", async () => {
    const { workspaceId, projectId } = await createShared("notify");
    const sharedRunnerId = await registerRunnerOn(workspaceId, projectId);
    const assignee = await createHuman("assignee");
    const removed = await createHuman("removed");
    await addSharedMember(workspaceId, projectId, assignee.id, "read");
    await addSharedMember(workspaceId, projectId, removed.id, "read");

    const issueId = await createIssueIn(projectId, "notify");
    await moveToReviewIn(projectId, issueId);
    const attempt = await seedAttempt(issueId, { runner: sharedRunnerId });
    await world.database.db
      .update(issues)
      .set({ assigneeHumanId: assignee.id })
      .where(eq(issues.id, issueId));
    const marker = `secret-${randomUUID()}`;
    const before = await notificationsFor(assignee.id, issueId);
    expect(before).toHaveLength(0);

    // Revoke the removed human's access before publication: they have no live read.
    await world.database.db
      .delete(projectAccessGrants)
      .where(
        and(
          eq(projectAccessGrants.projectId, projectId),
          eq(projectAccessGrants.humanId, removed.id),
        ),
      );
    const submitted = await submitReport(attempt.reviewerToken, issueId, {
      ...reportBody({
        summary: `Private summary ${marker}`,
        limitations: [`Limited ${marker}`],
        findings: [finding({ evidence: `Evidence ${marker}` })],
      }),
    });
    expect(submitted.status).toBe(201);

    const adminRows = await notificationsFor(world.adminHumanId, issueId);
    expect(adminRows).toHaveLength(1);
    expect(adminRows[0]?.kind).toBe("review_result");
    expect(adminRows[0]?.summary).not.toContain(marker);
    const assigneeRows = await notificationsFor(assignee.id, issueId);
    expect(assigneeRows).toHaveLength(1);
    expect(assigneeRows[0]?.summary).toContain("Reviewer assessment: Request changes");
    expect(assigneeRows[0]?.summary).toContain("Reviewer disclosed 1 limitation");
    expect(assigneeRows[0]?.summary).not.toContain(marker);

    // The reader can load the notification and the report over HTTP.
    const listedNotifications = await world.api("/api/notifications", { cookie: assignee.cookie });
    expect(listedNotifications.status).toBe(200);
    const items = list(field(listedNotifications.body, "items"));
    const matching = items.filter(
      (item) => field(recordOf(field(item, "issue")), "id") === issueId,
    );
    expect(matching).toHaveLength(1);
    expect(field(matching[0], "kind")).toBe("review_result");
    expect(field(matching[0], "summary")).not.toContain(marker);
    const readerReports = await reportsOf(issueId, assignee.cookie);
    expect(readerReports.status).toBe(200);
    expect(list(readerReports.body)).toHaveLength(1);

    // A revoked-access requester is really in recipientHumanIds but filtered by live access.
    const removedIssue = await createIssueIn(projectId, "lost-access");
    await moveToReviewIn(projectId, removedIssue);
    const removedAttempt = await seedAttempt(removedIssue, { runner: sharedRunnerId });
    await world.database.db
      .update(issues)
      .set({ assigneeHumanId: removed.id })
      .where(eq(issues.id, removedIssue));
    await world.database.db
      .update(runnerDispatches)
      .set({ requestedByHumanId: removed.id })
      .where(eq(runnerDispatches.id, removedAttempt.dispatchId));
    const removedSubmit = await submitReport(
      removedAttempt.reviewerToken,
      removedIssue,
      reportBody({}),
    );
    expect(removedSubmit.status).toBe(201);
    expect(await notificationsFor(removed.id, removedIssue)).toHaveLength(0);
    expect(
      await world.database.db
        .select()
        .from(notifications)
        .where(
          and(eq(notifications.issueId, removedIssue), eq(notifications.kind, "review_result")),
        ),
    ).toHaveLength(0);

    // A deactivated requester/assignee is never notified either.
    const deactivated = await createHuman("deactivated");
    await addSharedMember(workspaceId, projectId, deactivated.id, "read");
    await world.database.db
      .update(humans)
      .set({ deactivatedAt: new Date() })
      .where(eq(humans.id, deactivated.id));
    const deactivatedIssue = await createIssueIn(projectId, "deactivated-access");
    await moveToReviewIn(projectId, deactivatedIssue);
    const deactivatedAttempt = await seedAttempt(deactivatedIssue, { runner: sharedRunnerId });
    await world.database.db
      .update(issues)
      .set({ assigneeHumanId: deactivated.id })
      .where(eq(issues.id, deactivatedIssue));
    await world.database.db
      .update(runnerDispatches)
      .set({ requestedByHumanId: deactivated.id })
      .where(eq(runnerDispatches.id, deactivatedAttempt.dispatchId));
    const deactivatedSubmit = await submitReport(
      deactivatedAttempt.reviewerToken,
      deactivatedIssue,
      reportBody({}),
    );
    expect(deactivatedSubmit.status).toBe(201);
    expect(await notificationsFor(deactivated.id, deactivatedIssue)).toHaveLength(0);
    expect(
      await world.database.db
        .select()
        .from(notifications)
        .where(
          and(eq(notifications.issueId, deactivatedIssue), eq(notifications.kind, "review_result")),
        ),
    ).toHaveLength(0);

    // Preferences do not suppress review_result.
    await world.database.db.insert(humanNotificationPreferences).values({
      humanId: world.adminHumanId,
      notifyOnQuestion: false,
      notifyOnHandoff: false,
    });
    const issue2 = await createIssueIn(projectId, "prefs");
    await moveToReviewIn(projectId, issue2);
    const attempt2 = await seedAttempt(issue2, { runner: sharedRunnerId });
    const submitted2 = await submitReport(attempt2.reviewerToken, issue2, reportBody({}));
    expect(submitted2.status).toBe(201);
    const adminPrefsRows = await notificationsFor(world.adminHumanId, issue2);
    expect(adminPrefsRows).toHaveLength(1);
    expect(adminPrefsRows[0]?.kind).toBe("review_result");
  });

  it("conforms report and termination lifecycles to spec/review_report.spock", async () => {
    const reportIssue = await createIssueIn(world.projectId, "trace-report");
    const reportTrace = createTrace(await observeReportTrace(reportIssue));
    await moveToReviewIn(world.projectId, reportIssue);
    const reportAttempt = await seedAttempt(reportIssue);
    reportTrace.step("start_review", await observeReportTrace(reportIssue));
    const published = await submitReport(reportAttempt.reviewerToken, reportIssue, reportBody({}));
    expect(published.status).toBe(201);
    reportTrace.step("publish_changes", await observeReportTrace(reportIssue));
    const retry = await submitReport(reportAttempt.reviewerToken, reportIssue, reportBody({}));
    expect(retry.status).toBe(401);
    reportTrace.step("duplicate_publish", await observeReportTrace(reportIssue));
    await conformReportTrace(reportTrace);

    const failedIssue = await createIssueIn(world.projectId, "trace-failed");
    const failedTrace = createTrace(await observeReportTrace(failedIssue));
    await moveToReviewIn(world.projectId, failedIssue);
    const failedAttempt = await seedAttempt(failedIssue);
    failedTrace.step("start_review", await observeReportTrace(failedIssue));
    const released = await world.api(`/api/issues/${failedIssue}/work-sessions/stop`, {
      method: "POST",
      token: failedAttempt.supervisorToken,
      body: { sessionId: failedAttempt.sessionId, outcome: "released" },
    });
    expect(released.status).toBe(200);
    failedTrace.step("fail_attempt", await observeReportTrace(failedIssue));
    await conformReportTrace(failedTrace);

    const inconclusiveIssue = await createIssueIn(world.projectId, "trace-inconclusive");
    const inconclusiveTrace = createTrace(await observeReportTrace(inconclusiveIssue));
    await moveToReviewIn(world.projectId, inconclusiveIssue);
    const inconclusiveAttempt = await seedAttempt(inconclusiveIssue);
    inconclusiveTrace.step("start_review", await observeReportTrace(inconclusiveIssue));
    const inconclusive = await submitReport(inconclusiveAttempt.reviewerToken, inconclusiveIssue, {
      recommendation: "inconclusive",
      summary: "Evidence is incomplete.",
      limitations: ["Browser tests were unavailable."],
      findings: [],
    });
    expect(inconclusive.status).toBe(201);
    inconclusiveTrace.step("publish_inconclusive", await observeReportTrace(inconclusiveIssue));
    await conformReportTrace(inconclusiveTrace);

    const expiredIssue = await createIssueIn(world.projectId, "trace-expired");
    const expiredTrace = createTrace(await observeReportTrace(expiredIssue));
    await moveToReviewIn(world.projectId, expiredIssue);
    const expiredAttempt = await seedAttempt(expiredIssue);
    expiredTrace.step("start_review", await observeReportTrace(expiredIssue));
    await world.database.sql`
      update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${expiredAttempt.sessionId}
    `;
    await world.sweepSessions();
    expiredTrace.step("expire_attempt", await observeReportTrace(expiredIssue));
    await conformReportTrace(expiredTrace);

    const queuedExpiredIssue = await createIssueIn(world.projectId, "trace-queued-expired");
    const queuedExpiredTrace = createTrace(await observeReportTrace(queuedExpiredIssue));
    await moveToReviewIn(world.projectId, queuedExpiredIssue);
    queuedExpiredTrace.step("open_review", await observeReportTrace(queuedExpiredIssue));
    const queuedExpiredAttempt = await world.seedPendingReviewAttempt(
      queuedExpiredIssue,
      runnerId,
      { baseSha, headSha },
    );
    await world.database.sql`
      update runner_commands
      set created_at = statement_timestamp() - interval '2 hours',
          expires_at = statement_timestamp() - interval '1 minute'
      where dispatch_id = ${queuedExpiredAttempt.dispatchId} and kind = 'dispatch'
    `;
    const queuedExpiredListed = await world.api(`/api/issues/${queuedExpiredIssue}/dispatches`, {
      cookie: world.cookie,
    });
    expect(queuedExpiredListed.status).toBe(200);
    queuedExpiredTrace.step("expire_queued", await observeReportTrace(queuedExpiredIssue));
    await conformReportTrace(queuedExpiredTrace);

    const cancelledIssue = await createIssueIn(world.projectId, "trace-cancelled");
    const cancelledTrace = createTrace(await observeReportTrace(cancelledIssue));
    await moveToReviewIn(world.projectId, cancelledIssue);
    const cancelledAttempt = await seedAttempt(cancelledIssue);
    cancelledTrace.step("start_review", await observeReportTrace(cancelledIssue));
    expect(
      (
        await world.api(`/api/issues/${cancelledIssue}/work-sessions/stop-request`, {
          method: "POST",
          cookie: world.cookie,
          body: { reason: "Trace cancel" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await world.api(`/api/issues/${cancelledIssue}/work-sessions/stop`, {
          method: "POST",
          token: cancelledAttempt.supervisorToken,
          body: { sessionId: cancelledAttempt.sessionId, outcome: "released" },
        })
      ).status,
    ).toBe(401);
    cancelledTrace.step("cancel_attempt", await observeReportTrace(cancelledIssue));
    await conformReportTrace(cancelledTrace);

    // Approval with two live recipients: per-recipient notification count stays
    // one; redelivery is idempotent and keeps the model's NotifiedOnce.
    const shared = await createShared("trace-approval");
    const sharedTraceRunner = await registerRunnerOn(shared.workspaceId, shared.projectId);
    const secondRecipient = await createHuman("trace-second");
    await addSharedMember(shared.workspaceId, shared.projectId, secondRecipient.id, "read");
    const approvalIssue = await createIssueIn(shared.projectId, "trace-approval");
    const approvalTrace = createTrace(await observeReportTrace(approvalIssue));
    await moveToReviewIn(shared.projectId, approvalIssue);
    const approvalAttempt = await seedAttempt(approvalIssue, { runner: sharedTraceRunner });
    await world.database.db
      .update(issues)
      .set({ assigneeHumanId: secondRecipient.id })
      .where(eq(issues.id, approvalIssue));
    approvalTrace.step("start_review", await observeReportTrace(approvalIssue));
    const approval = await submitReport(approvalAttempt.reviewerToken, approvalIssue, {
      recommendation: "recommend_approval",
      summary: "Approved.",
      limitations: [],
      findings: [],
    });
    expect(approval.status).toBe(201);
    expect((await notificationsFor(world.adminHumanId, approvalIssue)).length).toBe(1);
    expect((await notificationsFor(secondRecipient.id, approvalIssue)).length).toBe(1);
    approvalTrace.step("publish_approval", await observeReportTrace(approvalIssue));
    const redelivered = await submitReport(approvalAttempt.reviewerToken, approvalIssue, {
      recommendation: "recommend_approval",
      summary: "Approved.",
      limitations: [],
      findings: [],
    });
    expect(redelivered.status).toBe(401);
    approvalTrace.step("redeliver_result", await observeReportTrace(approvalIssue));
    await conformReportTrace(approvalTrace);

    const uncertainTraceIssue = await createIssueIn(world.projectId, "trace-uncertain");
    const uncertainTrace = createTrace(await observeReportTrace(uncertainTraceIssue));
    await moveToReviewIn(world.projectId, uncertainTraceIssue);
    const uncertainTraceAttempt = await seedAttempt(uncertainTraceIssue);
    uncertainTrace.step("start_review", await observeReportTrace(uncertainTraceIssue));
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, uncertainTraceAttempt.dispatchId));
    uncertainTrace.step("mark_uncertain", await observeReportTrace(uncertainTraceIssue));
    await conformReportTrace(uncertainTrace);
  });

  it("records durable history on lazy retirement before a preflight or another attempt", async () => {
    const expiryIssue = await createIssueIn(world.projectId, "lazy-retire");
    await moveToReviewIn(world.projectId, expiryIssue);
    const first = await seedAttempt(expiryIssue);
    await world.database.sql`
      update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${first.sessionId}
    `;
    // Seeding again runs lazy retirement: the lapsed attempt must still get a
    // termination row, activity and one notification before the new attempt.
    const second = await seedAttempt(expiryIssue);
    expect(second.dispatchId).not.toBe(first.dispatchId);
    const [firstDispatch] = await world.database.db
      .select({ state: runnerDispatches.state })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, first.dispatchId));
    expect(firstDispatch?.state).toBe("ended");
    const [firstSession] = await world.database.db
      .select({ status: workSessions.status })
      .from(workSessions)
      .where(eq(workSessions.id, first.sessionId));
    expect(firstSession?.status).toBe("expired");
    const firstTerminations = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, first.dispatchId));
    expect(firstTerminations).toHaveLength(1);
    expect(firstTerminations[0]?.reason).toBe("expired");
    expect(firstTerminations[0]?.workSessionId).toBe(first.sessionId);
    expect((await activitiesFor(expiryIssue)).map((row) => row.type)).toContain(
      "issue_review_expired",
    );
    expect(await notificationsFor(world.adminHumanId, expiryIssue)).toHaveLength(1);
    const firstAttempt =
      recordOf(
        list((await attemptsOf(expiryIssue)).body).find(
          (item) => field(recordOf(item), "dispatchId") === first.dispatchId,
        ),
      ) ?? {};
    expect(field(firstAttempt, "state")).toBe("expired");
    expect(field(firstAttempt, "terminationReason")).toBe("expired");
    await world.sweepSessions();
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, first.dispatchId)),
    ).toHaveLength(1);
    expect(await notificationsFor(world.adminHumanId, expiryIssue)).toHaveLength(1);

    // A queued Dispatch whose command expired lazily retires as expired with
    // its notification history and an acked dispatch command, then allows a
    // fresh queued attempt.
    const queuedIssue = await createIssueIn(world.projectId, "lazy-queued");
    await moveToReviewIn(world.projectId, queuedIssue);
    const pending = await world.seedPendingReviewAttempt(queuedIssue, runnerId, {
      baseSha,
      headSha,
    });
    await world.database.sql`
      update runner_commands
      set created_at = statement_timestamp() - interval '2 hours',
          expires_at = statement_timestamp() - interval '1 minute'
      where dispatch_id = ${pending.dispatchId} and kind = 'dispatch'
    `;
    const nextPending = await world.seedPendingReviewAttempt(queuedIssue, runnerId, {
      baseSha,
      headSha,
    });
    expect(nextPending.dispatchId).not.toBe(pending.dispatchId);
    const pendingDispatch = await world.database.db
      .select({ state: runnerDispatches.state })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, pending.dispatchId));
    expect(pendingDispatch[0]?.state).toBe("ended");
    const pendingTerminations = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, pending.dispatchId));
    expect(pendingTerminations).toHaveLength(1);
    expect(pendingTerminations[0]?.reason).toBe("expired");
    expect(pendingTerminations[0]?.workSessionId).toBeNull();
    const pendingActivities = await activitiesFor(queuedIssue);
    expect(pendingActivities.map((row) => row.type)).toContain("issue_review_expired");
    expect(pendingActivities.map((row) => row.type)).not.toContain("issue_review_cancelled");
    const pendingNotifications = await notificationsFor(world.adminHumanId, queuedIssue);
    expect(pendingNotifications).toHaveLength(1);
    expect(pendingNotifications[0]?.kind).toBe("review_result");
    expect(pendingNotifications[0]?.summary).toContain("expired");
    const pendingCommands = await world.database.db
      .select({ kind: runnerCommands.kind, ackedAt: runnerCommands.ackedAt })
      .from(runnerCommands)
      .where(eq(runnerCommands.dispatchId, pending.dispatchId));
    expect(
      pendingCommands.filter((row) => row.kind === "dispatch").every((row) => row.ackedAt !== null),
    ).toBe(true);

    // Expiry notifies the requester and current assignee once per eligible
    // recipient when they are different humans.
    const shared = await createShared("queued-expiry");
    const sharedRunnerId = await registerRunnerOn(shared.workspaceId, shared.projectId);
    const assignee = await createHuman("queued-expiry-assignee");
    await addSharedMember(shared.workspaceId, shared.projectId, assignee.id, "read");
    const twoRecipientIssue = await createIssueIn(shared.projectId, "lazy-queued-recipients");
    await moveToReviewIn(shared.projectId, twoRecipientIssue);
    const twoRecipientPending = await world.seedPendingReviewAttempt(
      twoRecipientIssue,
      sharedRunnerId,
      { baseSha, headSha },
    );
    await world.database.db
      .update(issues)
      .set({ assigneeHumanId: assignee.id })
      .where(eq(issues.id, twoRecipientIssue));
    await world.database.sql`
      update runner_commands
      set created_at = statement_timestamp() - interval '2 hours',
          expires_at = statement_timestamp() - interval '1 minute'
      where dispatch_id = ${twoRecipientPending.dispatchId} and kind = 'dispatch'
    `;
    const settledList = await world.api(`/api/issues/${twoRecipientIssue}/dispatches`, {
      cookie: world.cookie,
    });
    expect(settledList.status).toBe(200);
    expect(
      await world.database.db
        .select({ reason: reviewAttemptTerminations.reason })
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, twoRecipientPending.dispatchId)),
    ).toEqual([{ reason: "expired" }]);
    const requesterNotifications = (
      await notificationsFor(world.adminHumanId, twoRecipientIssue)
    ).filter((row) => row.kind === "review_result");
    expect(requesterNotifications).toHaveLength(1);
    const assigneeNotifications = (await notificationsFor(assignee.id, twoRecipientIssue)).filter(
      (row) => row.kind === "review_result",
    );
    expect(assigneeNotifications).toHaveLength(1);
  });

  it("records expired and notifies when an uncertain attempt resolves after the sweep", async () => {
    const markUncertain = async (dispatchId: string) => {
      await world.database.db
        .update(runnerDispatches)
        .set({ state: "uncertain", needsHumanResolution: true })
        .where(eq(runnerDispatches.id, dispatchId));
    };
    const lapse = async (sessionId: string) => {
      await world.database.sql`
        update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
        where id = ${sessionId}
      `;
    };

    // Sweep first expires the session while leaving the uncertain Dispatch;
    // resolution must still record expired + one notification (parity with
    // resolving immediately).
    const sweptIssue = await createIssueIn(world.projectId, "resolve-after-sweep");
    await moveToReviewIn(world.projectId, sweptIssue);
    const sweptAttempt = await seedAttempt(sweptIssue);
    await markUncertain(sweptAttempt.dispatchId);
    await lapse(sweptAttempt.sessionId);
    await world.sweepSessions();
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, sweptAttempt.dispatchId)),
    ).toHaveLength(0);
    expect(
      (await notificationsFor(world.adminHumanId, sweptIssue)).filter(
        (row) => row.kind === "review_result",
      ),
    ).toHaveLength(0);
    const sweptResolved = await world.api(
      `/api/runners/dispatches/${sweptAttempt.dispatchId}/resolve`,
      { method: "POST", cookie: world.cookie, body: { outcome: "released" } },
    );
    expect(sweptResolved.status).toBe(200);
    const sweptTerminations = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, sweptAttempt.dispatchId));
    expect(sweptTerminations).toHaveLength(1);
    expect(sweptTerminations[0]?.reason).toBe("expired");
    expect((await activitiesFor(sweptIssue)).map((row) => row.type)).toContain(
      "issue_review_expired",
    );
    const sweptNotifications = await notificationsFor(world.adminHumanId, sweptIssue);
    expect(sweptNotifications).toHaveLength(1);
    expect(sweptNotifications[0]?.kind).toBe("review_result");
    expect(sweptNotifications[0]?.summary).toContain("expired");

    // Resolving immediately after the lease lapsed yields the same outcome.
    const directIssue = await createIssueIn(world.projectId, "resolve-lapsed-direct");
    await moveToReviewIn(world.projectId, directIssue);
    const directAttempt = await seedAttempt(directIssue);
    await markUncertain(directAttempt.dispatchId);
    await lapse(directAttempt.sessionId);
    const directResolved = await world.api(
      `/api/runners/dispatches/${directAttempt.dispatchId}/resolve`,
      { method: "POST", cookie: world.cookie, body: { outcome: "released" } },
    );
    expect(directResolved.status).toBe(200);
    const directTerminations = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, directAttempt.dispatchId));
    expect(directTerminations).toHaveLength(1);
    expect(directTerminations[0]?.reason).toBe("expired");
    const directNotifications = await notificationsFor(world.adminHumanId, directIssue);
    expect(directNotifications).toHaveLength(1);
    expect(directNotifications[0]?.kind).toBe("review_result");
  });

  it("cancels a queued review attempt on Trash and preserves uncertain attempts", async () => {
    const queuedIssue = await createIssueIn(world.projectId, "trash-queued");
    await moveToReviewIn(world.projectId, queuedIssue);
    const pending = await world.seedPendingReviewAttempt(queuedIssue, runnerId, {
      baseSha,
      headSha,
    });
    const trashedQueued = await world.api(`/api/issues/${queuedIssue}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(trashedQueued.status).toBe(204);
    const pendingDispatch = await world.database.db
      .select({ state: runnerDispatches.state })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, pending.dispatchId));
    expect(pendingDispatch[0]?.state).toBe("ended");
    const pendingTerminations = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, pending.dispatchId));
    expect(pendingTerminations).toHaveLength(1);
    expect(pendingTerminations[0]?.reason).toBe("cancelled");
    expect((await activitiesFor(queuedIssue)).map((row) => row.type)).toContain(
      "issue_review_cancelled",
    );
    const pendingCommands = await world.database.db
      .select({ kind: runnerCommands.kind, ackedAt: runnerCommands.ackedAt })
      .from(runnerCommands)
      .where(eq(runnerCommands.dispatchId, pending.dispatchId));
    expect(
      pendingCommands.filter((row) => row.kind === "dispatch").every((row) => row.ackedAt !== null),
    ).toBe(true);
    expect(pendingCommands.some((row) => row.kind === "cancel")).toBe(false);
    const restoredQueued = await world.api(`/api/issues/${queuedIssue}/restore`, {
      method: "POST",
      cookie: world.cookie,
    });
    expect(restoredQueued.status).toBe(200);
    expect(recordOf(list((await attemptsOf(queuedIssue)).body)[0])).toMatchObject({
      state: "cancelled",
      terminationReason: "cancelled",
    });

    // Uncertain work is not silently settled by Trash; it stays resolvable.
    const uncertainIssue = await createIssueIn(world.projectId, "trash-uncertain");
    await moveToReviewIn(world.projectId, uncertainIssue);
    const uncertainAttempt = await seedAttempt(uncertainIssue);
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, uncertainAttempt.dispatchId));
    await world.database.sql`
      update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${uncertainAttempt.sessionId}
    `;
    const trashedUncertain = await world.api(`/api/issues/${uncertainIssue}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(trashedUncertain.status).toBe(204);
    const uncertainRow = await world.database.db
      .select({
        state: runnerDispatches.state,
        needsHumanResolution: runnerDispatches.needsHumanResolution,
      })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, uncertainAttempt.dispatchId));
    expect(uncertainRow[0]?.state).toBe("uncertain");
    expect(uncertainRow[0]?.needsHumanResolution).toBe(true);
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, uncertainAttempt.dispatchId)),
    ).toHaveLength(0);
    expect(
      (await activitiesFor(uncertainIssue)).filter(
        (row) => row.type === "issue_review_cancelled" || row.type === "issue_review_expired",
      ),
    ).toHaveLength(0);
    const restoredUncertain = await world.api(`/api/issues/${uncertainIssue}/restore`, {
      method: "POST",
      cookie: world.cookie,
    });
    expect(restoredUncertain.status).toBe(200);
    const resolvedUncertain = await world.api(
      `/api/runners/dispatches/${uncertainAttempt.dispatchId}/resolve`,
      { method: "POST", cookie: world.cookie, body: { outcome: "released" } },
    );
    expect(resolvedUncertain.status).toBe(200);
    const resolvedTerminations = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, uncertainAttempt.dispatchId));
    expect(resolvedTerminations).toHaveLength(1);
    expect(resolvedTerminations[0]?.reason).toBe("expired");
    expect((await activitiesFor(uncertainIssue)).map((row) => row.type)).toContain(
      "issue_review_expired",
    );
    expect(
      (await notificationsFor(world.adminHumanId, uncertainIssue)).filter(
        (row) => row.kind === "review_result",
      ),
    ).toHaveLength(1);
  });

  it("keeps a trashed uncertain attempt resolvable and unblocks project Trash after settlement", async () => {
    const project = await world.api(`/api/workspaces/${world.workspaceId}/projects`, {
      method: "POST",
      cookie: world.cookie,
      body: { name: "trash-uncertain-direct", key: `TU${randomUUID().slice(0, 5).toUpperCase()}` },
    });
    expect(project.status).toBe(201);
    const projectId = str(field(project.body, "id"));
    const projectRunnerId = await registerRunnerOn(world.workspaceId, projectId);
    const issueId = await createIssueIn(projectId, "trash-uncertain-direct");
    await moveToReviewIn(projectId, issueId);
    const attempt = await seedAttempt(issueId, { runner: projectRunnerId });
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, attempt.dispatchId));
    await world.database.sql`
      update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${attempt.sessionId}
    `;

    const trashed = await world.api(`/api/issues/${issueId}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(trashed.status).toBe(204);
    const [preserved] = await world.database.db
      .select({
        state: runnerDispatches.state,
        needsHumanResolution: runnerDispatches.needsHumanResolution,
      })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, attempt.dispatchId));
    expect(preserved).toEqual({ state: "uncertain", needsHumanResolution: true });

    // Purging the trashed issue is also blocked until the uncertain review is
    // resolved by a human so review history cannot be recreated after purge.
    const purgeBlocked = await world.api(`/api/issues/${issueId}/purge`, {
      method: "POST",
      cookie: world.cookie,
    });
    expect(purgeBlocked.status).toBe(409);
    expect(field(purgeBlocked.body, "code")).toBe("issue_active_session_exists");

    // An unresolved uncertain dispatch still blocks deleting the project.
    const blocked = await world.api(`/api/projects/${projectId}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(blocked.status).toBe(409);
    expect(field(blocked.body, "code")).toBe("project_active_work_exists");

    // Direct human resolution works even while the issue sits in Trash; it
    // needs no restore first and records expired history/notification.
    const resolved = await world.api(`/api/runners/dispatches/${attempt.dispatchId}/resolve`, {
      method: "POST",
      cookie: world.cookie,
      body: { outcome: "released" },
    });
    expect(resolved.status).toBe(200);
    const [settled] = await world.database.db
      .select({
        state: runnerDispatches.state,
        needsHumanResolution: runnerDispatches.needsHumanResolution,
      })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, attempt.dispatchId));
    expect(settled).toEqual({ state: "ended", needsHumanResolution: false });
    const terminations = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.dispatchId, attempt.dispatchId));
    expect(terminations.map((row) => row.reason)).toEqual(["expired"]);
    expect((await activitiesFor(issueId)).map((row) => row.type)).toContain("issue_review_expired");
    expect(
      (await notificationsFor(world.adminHumanId, issueId)).filter(
        (row) => row.kind === "review_result",
      ),
    ).toHaveLength(1);

    const removed = await world.api(`/api/projects/${projectId}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(removed.status).toBe(204);
  });

  it("refuses to resolve or settle an uncertain review on a purged issue", async () => {
    const issueId = await createIssueIn(world.projectId, "purged-uncertain");
    await moveToReviewIn(world.projectId, issueId);
    const attempt = await seedAttempt(issueId);
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, attempt.dispatchId));
    await world.database.sql`
      update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${attempt.sessionId}
    `;
    await world.database.sql`
      update issues
      set deleted_at = statement_timestamp(),
          deleted_by_human_id = ${world.adminHumanId},
          purged_at = statement_timestamp()
      where id = ${issueId}
    `;

    const resolved = await world.api(`/api/runners/dispatches/${attempt.dispatchId}/resolve`, {
      method: "POST",
      cookie: world.cookie,
      body: { outcome: "released" },
    });
    expect(resolved.status).toBe(404);
    expect(field(resolved.body, "code")).toBe("dispatch_not_found");

    const [dispatchRow] = await world.database.db
      .select({ agentId: runnerDispatches.agentId })
      .from(runnerDispatches)
      .where(eq(runnerDispatches.id, attempt.dispatchId));
    const settled = await world.database.db.transaction(async (tx) =>
      settleReviewAttempt(tx, {
        dispatchId: attempt.dispatchId,
        issueId,
        workSessionId: attempt.sessionId,
        agentId: dispatchRow!.agentId,
        reason: "expired",
        priorState: "uncertain",
      }),
    );
    expect(settled).toBe(false);
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.dispatchId, attempt.dispatchId)),
    ).toHaveLength(0);
    expect(
      (await activitiesFor(issueId)).filter((row) =>
        ["issue_review_expired", "issue_review_cancelled", "issue_review_failed"].includes(
          row.type,
        ),
      ),
    ).toEqual([]);
    expect(await notificationsFor(world.adminHumanId, issueId)).toEqual([]);
  });

  it("serializes concurrent report, human action and revocation writes without deadlock", async () => {
    // Report publication vs host revocation, repeated to overlap locks.
    for (let round = 0; round < 3; round += 1) {
      const host = await world.enroll(`race-revoke-${randomUUID().slice(0, 8)}`);
      const raceRunnerId = await world.registerRunner(host.credential);
      const issueId = await createIssueIn(world.projectId, `race-revoke-${round}`);
      await moveToReviewIn(world.projectId, issueId);
      const attempt = await seedAttempt(issueId, { runner: raceRunnerId });
      const [report, revoked] = await Promise.all([
        submitReport(attempt.reviewerToken, issueId, reportBody({})),
        world.api(`/api/runner-hosts/${host.hostId}/revoke`, {
          method: "POST",
          cookie: world.cookie,
          body: {},
        }),
      ]);
      expect(revoked.status).toBe(200);
      expect([201, 401, 409]).toContain(report.status);
      const reports = await reportsOfAttempt(attempt.dispatchId);
      const terminations = await terminationsOf(attempt.dispatchId);
      expect(reports.length + terminations.length).toBe(1);
      const reportWon = report.status === 201;
      expect(reports).toHaveLength(reportWon ? 1 : 0);
      expect(terminations).toHaveLength(reportWon ? 0 : 1);
      expect(terminations.map((row) => row.reason)).toEqual(reportWon ? [] : ["cancelled"]);
    }

    // Report publication vs one-shot offline marking.
    for (let round = 0; round < 2; round += 1) {
      const host = await world.enroll(`race-offline-${randomUUID().slice(0, 8)}`);
      const raceRunnerId = await world.registerRunner(host.credential);
      const issueId = await createIssueIn(world.projectId, `race-offline-${round}`);
      await moveToReviewIn(world.projectId, issueId);
      const attempt = await seedAttempt(issueId, { runner: raceRunnerId });
      const [report, offline] = await Promise.all([
        submitReport(attempt.reviewerToken, issueId, reportBody({})),
        world.api(`/api/runners/${raceRunnerId}/offline`, {
          method: "POST",
          token: host.credential,
        }),
      ]);
      expect(offline.status).toBe(200);
      expect([201, 401, 409]).toContain(report.status);
      const reports = await reportsOfAttempt(attempt.dispatchId);
      const terminations = await terminationsOf(attempt.dispatchId);
      expect(reports.length + terminations.length).toBe(1);
    }

    // Human status change leaving Review vs host revocation.
    for (let round = 0; round < 2; round += 1) {
      const host = await world.enroll(`race-human-${randomUUID().slice(0, 8)}`);
      const raceRunnerId = await world.registerRunner(host.credential);
      const issueId = await createIssueIn(world.projectId, `race-human-${round}`);
      await moveToReviewIn(world.projectId, issueId);
      const attempt = await seedAttempt(issueId, { runner: raceRunnerId });
      const [changed, revoked] = await Promise.all([
        world.api(`/api/issues/${issueId}`, {
          method: "PATCH",
          cookie: world.cookie,
          body: { status: "todo" },
        }),
        world.api(`/api/runner-hosts/${host.hostId}/revoke`, {
          method: "POST",
          cookie: world.cookie,
          body: {},
        }),
      ]);
      expect(changed.status).toBe(200);
      expect(revoked.status).toBe(200);
      expect(await world.issueStatus(issueId)).toBe("todo");
      const [dispatchRow] = await world.database.db
        .select({ state: runnerDispatches.state })
        .from(runnerDispatches)
        .where(eq(runnerDispatches.id, attempt.dispatchId));
      expect(dispatchRow?.state).toBe("ended");
      const reports = await reportsOfAttempt(attempt.dispatchId);
      const terminations = await terminationsOf(attempt.dispatchId);
      expect(reports).toHaveLength(0);
      expect(terminations).toHaveLength(1);
      expect(terminations[0]?.reason).toBe("cancelled");
      expect(
        (await activitiesFor(issueId)).filter((row) => row.type === "issue_review_cancelled"),
      ).toHaveLength(1);
    }
  });

  it("retains reports with the issue through Trash, purge and workspace deletion", async () => {
    const { workspaceId, projectId } = await createShared("retain");
    const sharedRunnerId = await registerRunnerOn(workspaceId, projectId);
    const reader = await createHuman("reader");
    const outsider = await createHuman("outsider");
    await addSharedMember(workspaceId, projectId, reader.id, "read");

    const issueId = await createIssueIn(projectId, "retain");
    await moveToReviewIn(projectId, issueId);
    const attempt = await seedAttempt(issueId, { runner: sharedRunnerId, mode: "verify" });
    expect(
      (await hostChecks(attempt.dispatchId, [check()], { runner: sharedRunnerId })).status,
    ).toBe(200);
    const published = await submitReport(attempt.reviewerToken, issueId, reportBody({}));
    expect(published.status).toBe(201);

    const failedIssue = await createIssueIn(projectId, "retain-failed");
    await moveToReviewIn(projectId, failedIssue);
    const failedAttempt = await seedAttempt(failedIssue, { runner: sharedRunnerId });
    const released = await world.api(`/api/issues/${failedIssue}/work-sessions/stop`, {
      method: "POST",
      token: failedAttempt.supervisorToken,
      body: { sessionId: failedAttempt.sessionId, outcome: "released" },
    });
    expect(released.status).toBe(200);

    expect((await reportsOf(issueId, reader.cookie)).status).toBe(200);
    expect((await attemptsOf(issueId, reader.cookie)).status).toBe(200);
    expect((await reportsOf(issueId, outsider.cookie)).status).toBe(404);
    expect((await attemptsOf(issueId, outsider.cookie)).status).toBe(404);

    // Trash hides reports and attempts; notifications filter the trashed issue too.
    const trashed = await world.api(`/api/issues/${issueId}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(trashed.status).toBe(204);
    expect((await reportsOf(issueId)).status).toBe(404);
    expect((await attemptsOf(issueId)).status).toBe(404);
    const hiddenNotifications = await world.api("/api/notifications", { cookie: world.cookie });
    expect(
      list(field(hiddenNotifications.body, "items")).filter(
        (item) => field(recordOf(field(item, "issue")), "id") === issueId,
      ),
    ).toHaveLength(0);

    // Restore brings the retained report and checks back.
    const restored = await world.api(`/api/issues/${issueId}/restore`, {
      method: "POST",
      cookie: world.cookie,
    });
    expect(restored.status).toBe(200);
    expect((await reportsOf(issueId)).body).toHaveLength(1);

    // Purge deletes every retained report, check and termination row.
    expect(
      (await world.api(`/api/issues/${issueId}`, { method: "DELETE", cookie: world.cookie }))
        .status,
    ).toBe(204);
    const purged = await world.api(`/api/issues/${issueId}/purge`, {
      method: "POST",
      cookie: world.cookie,
    });
    expect(purged.status).toBe(200);
    expect(
      await world.database.db
        .select()
        .from(reviewReports)
        .where(eq(reviewReports.issueId, issueId)),
    ).toHaveLength(0);
    expect(
      await world.database.db
        .select()
        .from(reviewCheckReports)
        .where(eq(reviewCheckReports.issueId, issueId)),
    ).toHaveLength(0);
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(eq(reviewAttemptTerminations.issueId, issueId)),
    ).toHaveLength(0);
    const termIssueRows = await world.database.db
      .select()
      .from(reviewAttemptTerminations)
      .where(eq(reviewAttemptTerminations.issueId, failedIssue));
    expect(termIssueRows).toHaveLength(1);

    // Workspace deletion removes the reports, checks and terminations with it.
    const deleted = await world.api(`/api/workspaces/${workspaceId}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(deleted.status).toBe(204);
    const vanishedIssueIds = [issueId, failedIssue];
    expect(
      await world.database.db
        .select()
        .from(reviewReports)
        .where(inArray(reviewReports.issueId, vanishedIssueIds)),
    ).toHaveLength(0);
    expect(
      await world.database.db
        .select()
        .from(reviewCheckReports)
        .where(inArray(reviewCheckReports.issueId, vanishedIssueIds)),
    ).toHaveLength(0);
    expect(
      await world.database.db
        .select()
        .from(reviewAttemptTerminations)
        .where(inArray(reviewAttemptTerminations.issueId, vanishedIssueIds)),
    ).toHaveLength(0);
  });
});
