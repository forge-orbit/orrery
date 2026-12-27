/**
 * #414: the Review queue projects the latest attempt and current
 * recommendations without returning full report bodies or running per-row
 * queries. Real server + Postgres + temporary Git checkouts exercise running,
 * failed, cancelled, uncertain, inconclusive, outdated, historical and
 * conflicting results through the authenticated HTTP boundary.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTrace } from "vitest-spock";
import {
  IssueReviewStatus,
  ReviewAttemptsResponse,
  ReviewQueueResponse,
  ReviewReport,
  type ReviewQueueItem,
} from "@orrery/contract";
import {
  browserSessions,
  humans,
  issueReviewVisits,
  notifications,
  runnerDispatches,
  workSessions,
} from "../../db/schema.ts";
import { tokenHash } from "../../platform/tokens.ts";
import {
  field,
  headCommit,
  list,
  LiveRunnerWorld,
  recordOf,
  str,
  type LiveEnrollment,
} from "./live-runner-fixture.ts";

let world: LiveRunnerWorld;
let enrollment: LiveEnrollment;
let runnerId: string;
let baseSha: string;
let headSha: string;
let headSha2: string;

beforeAll(async () => {
  world = await LiveRunnerWorld.start();
  enrollment = await world.enroll("queue-host");
  runnerId = await world.registerRunner(enrollment.credential);
  const checkout = await world.checkout("queue");
  baseSha = headCommit(checkout);
  headSha = await world.commit(checkout, "change.txt", "first change\n");
  headSha2 = await world.commit(checkout, "change.txt", "second change\n");
}, 180_000);

afterAll(async () => {
  await world.close();
});

const approvalBody = (summary = "The change looks ready.") => ({
  recommendation: "recommend_approval",
  summary,
  limitations: [],
  findings: [],
});

const changesBody = (summary = "One blocker needs a fix.") => ({
  recommendation: "request_changes",
  summary,
  limitations: [],
  findings: [
    {
      id: "blocker-1",
      severity: "blocker",
      evidence: "The guard is missing.",
      suggestedAction: "Add the guard.",
      path: "src/app.ts",
      line: 7,
    },
  ],
});

const inconclusiveBody = (summary = "Could not finish the review.") => ({
  recommendation: "inconclusive",
  summary,
  limitations: ["The pinned file was unreadable."],
  findings: [],
});

async function reviewIssue(title: string, body = ""): Promise<string> {
  const issueId = await world.createIssue(`${title}-${randomUUID().slice(0, 8)}`);
  if (body !== "") {
    const updated = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { body },
    });
    if (updated.status !== 200) {
      throw new Error(
        `issue body update failed (${updated.status}): ${JSON.stringify(updated.body)}`,
      );
    }
  }
  await world.moveToReview(issueId);
  return issueId;
}

async function submitReport(
  token: string,
  issueId: string,
  body: Record<string, unknown>,
): Promise<ReviewReport> {
  const submitted = await world.api(`/api/issues/${issueId}/work-sessions/report`, {
    method: "POST",
    token,
    body,
  });
  if (submitted.status !== 201) {
    throw new Error(`report failed (${submitted.status}): ${JSON.stringify(submitted.body)}`);
  }
  return ReviewReport.parse(submitted.body);
}

async function seedAndReport(
  issueId: string,
  target: { baseSha: string; headSha: string },
  body: Record<string, unknown>,
) {
  const attempt = await world.seedReviewAttempt(issueId, runnerId, target);
  const report = await submitReport(attempt.reviewerToken, issueId, body);
  return { attempt, report };
}

async function queueOf(): Promise<ReviewQueueResponse> {
  const response = await world.api(`/api/workspaces/${world.workspaceId}/review-queue`, {
    cookie: world.cookie,
  });
  if (response.status !== 200) {
    throw new Error(`queue failed (${response.status}): ${JSON.stringify(response.body)}`);
  }
  return ReviewQueueResponse.parse(response.body);
}

async function queueItem(issueId: string) {
  const queue = await queueOf();
  return [...queue.waitingOnYou, ...queue.everyoneElse].find((item) => item.id === issueId);
}

async function statusOf(issueId: string) {
  const response = await world.api(`/api/issues/${issueId}/review-status`, {
    cookie: world.cookie,
  });
  if (response.status !== 200) {
    throw new Error(`status failed (${response.status}): ${JSON.stringify(response.body)}`);
  }
  return IssueReviewStatus.parse(response.body);
}

async function attemptsOf(issueId: string) {
  const response = await world.api(`/api/issues/${issueId}/review-attempts`, {
    cookie: world.cookie,
  });
  if (response.status !== 200) {
    throw new Error(`attempts failed (${response.status}): ${JSON.stringify(response.body)}`);
  }
  return ReviewAttemptsResponse.parse(response.body);
}

const TRACE_ATTEMPT_LABELS: Record<NonNullable<ReviewQueueItem["latestAttempt"]>["state"], string> =
  {
    queued: "Queued",
    running: "Running",
    uncertain: "Uncertain",
    failed: "Failed",
    cancelled: "Cancelled",
    expired: "Expired",
    reported: "Reported",
  };

function traceAttemptLabel(item: ReviewQueueItem): string {
  const attempt = item.latestAttempt;
  if (attempt === null) return "NoAttempt";
  return TRACE_ATTEMPT_LABELS[attempt.state];
}

async function observeQueueTrace(issueId: string): Promise<Record<string, unknown>> {
  const item = await queueItem(issueId);
  if (item === undefined) throw new Error(`issue ${issueId} is not in the Review queue`);
  const status = await statusOf(issueId);
  const newest = status.reports[0];
  const visitCurrent =
    newest === undefined ||
    (status.openVisit !== null && newest.report.snapshot.reviewVisitId === status.openVisit.id);
  const requirementsCurrent =
    newest === undefined ||
    newest.report.snapshot.requirementsRevisionId === status.currentRequirements.id;
  const isCurrent = (recommendation: "recommend_approval" | "request_changes") =>
    status.reports.some(
      (assessment) =>
        assessment.report.recommendation === recommendation &&
        assessment.freshness.state === "current",
    );
  return {
    visit_current: visitCurrent,
    requirements_current: requirementsCurrent,
    approval_current: isCurrent("recommend_approval"),
    changes_current: isCurrent("request_changes"),
    approval_listed: item.currentRecommendations.some(
      (recommendation) => recommendation.recommendation === "recommend_approval",
    ),
    changes_listed: item.currentRecommendations.some(
      (recommendation) => recommendation.recommendation === "request_changes",
    ),
    disagreement: item.reviewersDisagree,
    latest_attempt: traceAttemptLabel(item),
    warning: item.interruption !== null,
  };
}

async function releaseWithoutReport(
  issueId: string,
  attempt: { sessionId: string; supervisorToken: string },
) {
  const released = await world.api(`/api/issues/${issueId}/work-sessions/stop`, {
    method: "POST",
    token: attempt.supervisorToken,
    body: { sessionId: attempt.sessionId, outcome: "released" },
  });
  expect(released.status).toBe(200);
}

describe("Review queue evidence (#414)", () => {
  it("shows latest attempts and current recommendations without full report data", async () => {
    // Running attempt: warning + latest attempt, no completed report yet.
    const runningId = await reviewIssue("queue-running");
    const running = await world.seedReviewAttempt(runningId, runnerId, { baseSha, headSha });
    const runningItem = await queueItem(runningId);
    expect(runningItem?.latestAttempt).toMatchObject({
      dispatchId: running.dispatchId,
      runnerId,
      state: "running",
      recommendation: null,
      reportId: null,
    });
    expect(runningItem?.currentRecommendations).toEqual([]);
    expect(runningItem?.reviewersDisagree).toBe(false);
    expect(runningItem?.interruption?.attempt?.state).toBe("running");
    expect(runningItem?.interruption?.warning).toContain("cancel");

    // Queued attempt: distinct from running and no report.
    const queuedId = await reviewIssue("queue-queued");
    const queued = await world.seedPendingReviewAttempt(queuedId, runnerId, { baseSha, headSha });
    const queuedItem = await queueItem(queuedId);
    expect(queuedItem?.latestAttempt).toMatchObject({
      dispatchId: queued.dispatchId,
      runnerId,
      state: "queued",
      recommendation: null,
      reportId: null,
    });
    expect(queuedItem?.currentRecommendations).toEqual([]);
    expect(queuedItem?.interruption?.attempt?.state).toBe("queued");

    // Failed latest attempt stays separate from an earlier current report.
    const failedId = await reviewIssue("queue-failed");
    const approved = await seedAndReport(
      failedId,
      { baseSha, headSha },
      approvalBody("Approval stands."),
    );
    const failingAttempt = await world.seedReviewAttempt(failedId, runnerId, { baseSha, headSha });
    await releaseWithoutReport(failedId, failingAttempt);
    const failedItem = await queueItem(failedId);
    expect(failedItem?.latestAttempt).toMatchObject({
      dispatchId: failingAttempt.dispatchId,
      runnerId,
      state: "failed",
      terminationReason: "failed",
      recommendation: null,
      reportId: null,
    });
    expect(failedItem?.currentRecommendations).toEqual([
      { reportId: approved.report.id, recommendation: "recommend_approval" },
    ]);
    expect(failedItem?.reviewersDisagree).toBe(false);
    expect(failedItem?.interruption).toBeNull();

    // Uncertain attempt stays distinct and warns.
    const uncertainId = await reviewIssue("queue-uncertain");
    const uncertain = await world.seedReviewAttempt(uncertainId, runnerId, { baseSha, headSha });
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, uncertain.dispatchId));
    const uncertainItem = await queueItem(uncertainId);
    expect(uncertainItem?.latestAttempt).toMatchObject({
      dispatchId: uncertain.dispatchId,
      state: "uncertain",
      terminationReason: null,
      reportId: null,
    });
    expect(uncertainItem?.interruption?.attempt?.state).toBe("uncertain");
    expect(uncertainItem?.interruption?.warning).toContain("uncertain");

    // Cancelled/interrupted review remains in Review with cancellation history.
    const cancelledId = await reviewIssue("queue-cancelled");
    const interrupted = await world.seedReviewAttempt(cancelledId, runnerId, { baseSha, headSha });
    const stopRequest = await world.api(`/api/issues/${cancelledId}/work-sessions/stop-request`, {
      method: "POST",
      cookie: world.cookie,
      body: { reason: "Changed my mind" },
    });
    expect(stopRequest.status).toBe(200);
    const cancelledItem = await queueItem(cancelledId);
    expect(await world.issueStatus(cancelledId)).toBe("review");
    expect(cancelledItem?.latestAttempt).toMatchObject({
      dispatchId: interrupted.dispatchId,
      state: "cancelled",
      terminationReason: "cancelled",
      reportId: null,
    });
    expect(cancelledItem?.currentRecommendations).toEqual([]);
    expect(cancelledItem?.interruption).toBeNull();

    // Inconclusive is a reported attempt, not a failure.
    const inconclusiveId = await reviewIssue("queue-inconclusive");
    const inconclusive = await seedAndReport(
      inconclusiveId,
      { baseSha, headSha },
      inconclusiveBody(),
    );
    const inconclusiveItem = await queueItem(inconclusiveId);
    expect(inconclusiveItem?.latestAttempt).toMatchObject({
      dispatchId: inconclusive.attempt.dispatchId,
      state: "reported",
      recommendation: "inconclusive",
      reportId: inconclusive.report.id,
    });
    expect(inconclusiveItem?.currentRecommendations).toEqual([
      { reportId: inconclusive.report.id, recommendation: "inconclusive" },
    ]);
    expect(inconclusiveItem?.reviewersDisagree).toBe(false);

    // Opposing current reports stay visible together with disagreement.
    const conflictId = await reviewIssue("queue-conflict");
    const approval = await seedAndReport(
      conflictId,
      { baseSha, headSha },
      approvalBody("Approval on record."),
    );
    const changes = await seedAndReport(
      conflictId,
      { baseSha, headSha },
      changesBody("Changes on record."),
    );
    const conflictItem = await queueItem(conflictId);
    expect(conflictItem?.currentRecommendations).toHaveLength(2);
    expect(
      new Set(conflictItem?.currentRecommendations.map((item) => item.recommendation)),
    ).toEqual(new Set(["recommend_approval", "request_changes"]));
    expect(new Set(conflictItem?.currentRecommendations.map((item) => item.reportId))).toEqual(
      new Set([approval.report.id, changes.report.id]),
    );
    expect(conflictItem?.reviewersDisagree).toBe(true);
    expect(conflictItem?.latestAttempt?.state).toBe("reported");

    // Requirements edit makes the report outdated: no current recommendation.
    const outdatedId = await reviewIssue("queue-outdated");
    await seedAndReport(outdatedId, { baseSha, headSha }, approvalBody("Before the edit."));
    const edited = await world.api(`/api/issues/${outdatedId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { body: "New acceptance criteria." },
    });
    expect(edited.status).toBe(200);
    const outdatedItem = await queueItem(outdatedId);
    expect(outdatedItem?.currentRecommendations).toEqual([]);
    expect(outdatedItem?.reviewersDisagree).toBe(false);
    expect(outdatedItem?.latestAttempt?.state).toBe("reported");
    expect((await statusOf(outdatedId)).reports[0]?.freshness.state).toBe("outdated");

    // Comparison change also outdates reports.
    const movedId = await reviewIssue("queue-moved-comparison");
    await seedAndReport(movedId, { baseSha, headSha }, approvalBody("First comparison."));
    await seedAndReport(movedId, { baseSha, headSha: headSha2 }, changesBody("Second comparison."));
    const movedItem = await queueItem(movedId);
    expect(movedItem?.currentRecommendations).toEqual([
      { reportId: movedItem?.latestAttempt?.reportId, recommendation: "request_changes" },
    ]);
    expect(movedItem?.reviewersDisagree).toBe(false);
    expect((await statusOf(movedId)).reports.map((item) => item.freshness.state)).toEqual([
      "current",
      "outdated",
    ]);

    // Leaving and re-entering Review makes earlier reports historical.
    const historicalId = await reviewIssue("queue-historical");
    await seedAndReport(historicalId, { baseSha, headSha }, approvalBody("Old visit."));
    const sentBack = await world.api(`/api/issues/${historicalId}/send-back`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Revisit this later." },
    });
    expect(sentBack.status).toBe(200);
    const back = await world.api(`/api/issues/${historicalId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { status: "review" },
    });
    expect(back.status).toBe(200);
    const historicalItem = await queueItem(historicalId);
    expect(historicalItem?.currentRecommendations).toEqual([]);
    expect(historicalItem?.reviewersDisagree).toBe(false);
    expect((await statusOf(historicalId)).reports[0]?.freshness.state).toBe("historical");
    expect(historicalItem?.visitId).toBeTruthy();

    // Full report bodies, findings and requirement snapshots never enter the
    // queue response; only the compact recommendation references do.
    const marker = `private-report-marker-${randomUUID()}`;
    const secretId = await reviewIssue("queue-secret", `Requirements body ${marker}`);
    const secret = await seedAndReport(
      secretId,
      { baseSha, headSha },
      {
        recommendation: "request_changes",
        summary: `Summary ${marker}`,
        limitations: [`Limitation ${marker}`],
        findings: [
          {
            id: "blocker-1",
            severity: "blocker",
            evidence: `Evidence ${marker}`,
            suggestedAction: `Action ${marker}`,
            path: "src/app.ts",
          },
        ],
      },
    );
    const queue = await queueOf();
    const serialized = JSON.stringify(queue);
    expect(serialized).not.toContain(marker);
    expect(serialized).not.toContain("Summary ");
    expect(serialized).not.toContain("suggestedAction");
    const secretItem = [...queue.waitingOnYou, ...queue.everyoneElse].find(
      (item) => item.id === secretId,
    );
    expect(secretItem?.currentRecommendations).toEqual([
      { reportId: secret.report.id, recommendation: "request_changes" },
    ]);
  });

  it("keeps human controls, notification links and Trash/access filtering", async () => {
    const issueId = await reviewIssue("queue-controls");
    const report = await seedAndReport(
      issueId,
      { baseSha, headSha },
      changesBody("Needs a change before acceptance."),
    );
    const item = await queueItem(issueId);
    expect(item?.currentRecommendations).toEqual([
      { reportId: report.report.id, recommendation: "request_changes" },
    ]);

    // One review-result notification points at the issue metadata only.
    const feed = await world.api("/api/notifications", { cookie: world.cookie });
    expect(feed.status).toBe(200);
    const matching = list(field(feed.body, "items")).filter(
      (notification) => str(field(recordOf(field(notification, "issue")), "id")) === issueId,
    );
    expect(matching).toHaveLength(1);
    expect(field(matching[0], "kind")).toBe("review_result");
    expect(field(recordOf(field(matching[0], "issue")), "title")).toBeTruthy();

    // Trash hides the queue item and its notification; restore brings both back.
    const trashed = await world.api(`/api/issues/${issueId}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(trashed.status).toBe(204);
    expect(await queueItem(issueId)).toBeUndefined();
    const hiddenFeed = await world.api("/api/notifications", { cookie: world.cookie });
    expect(
      list(field(hiddenFeed.body, "items")).filter(
        (notification) => str(field(recordOf(field(notification, "issue")), "id")) === issueId,
      ),
    ).toHaveLength(0);
    const restored = await world.api(`/api/issues/${issueId}/restore`, {
      method: "POST",
      cookie: world.cookie,
    });
    expect(restored.status).toBe(200);
    expect((await queueItem(issueId))?.currentRecommendations).toEqual([
      { reportId: report.report.id, recommendation: "request_changes" },
    ]);

    // A foreign human has no access to this personal workspace's queue.
    const outsiderId = randomUUID();
    const email = `queue-outsider-${randomUUID().slice(0, 8)}@example.com`;
    const [outsider] = await world.database.db
      .insert(humans)
      .values({
        id: outsiderId,
        email,
        handle: `queue-outsider-${randomUUID().slice(0, 8)}`,
        passwordHash: "scrypt$unused",
        emailVerifiedAt: new Date(),
      })
      .returning({ id: humans.id });
    expect(outsider?.id).toBe(outsiderId);
    const outsiderToken = randomUUID();
    await world.database.db.insert(browserSessions).values({
      id: randomUUID(),
      humanId: outsiderId,
      tokenHash: tokenHash(outsiderToken),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const outsiderQueue = await world.api(`/api/workspaces/${world.workspaceId}/review-queue`, {
      cookie: `orrery_session=${outsiderToken}`,
    });
    expect(outsiderQueue.status).toBe(404);
    expect(field(outsiderQueue.body, "code")).toBe("workspace_not_found");

    // Queue send-back still records feedback and moves the issue to Todo; a
    // fresh visit starts when it returns to Review.
    const sendBack = await world.api(`/api/issues/${issueId}/send-back`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Please fix the guard." },
    });
    expect(sendBack.status).toBe(200);
    expect(await world.issueStatus(issueId)).toBe("todo");
    expect(await queueItem(issueId)).toBeUndefined();
    const visits = await world.database.db
      .select({ exitedAt: issueReviewVisits.exitedAt })
      .from(issueReviewVisits)
      .where(eq(issueReviewVisits.issueId, issueId));
    expect(visits[0]?.exitedAt).not.toBeNull();

    // Accepting from the queue ends the issue while preserving history.
    const acceptedId = await reviewIssue("queue-accept");
    await seedAndReport(acceptedId, { baseSha, headSha }, approvalBody("Ready to accept."));
    const accepted = await world.api(`/api/workspaces/${world.workspaceId}/review-queue/accept`, {
      method: "POST",
      cookie: world.cookie,
      body: { issueIds: [acceptedId] },
    });
    expect(accepted.status).toBe(200);
    expect(field(accepted.body, "acceptedCount")).toBe(1);
    expect(await world.issueStatus(acceptedId)).toBe("done");
    expect(await queueItem(acceptedId)).toBeUndefined();
    expect((await statusOf(acceptedId)).reports).toHaveLength(1);
  });

  it("retains attempt runner ids and linkable comparisons for queue navigation", async () => {
    const issueId = await reviewIssue("queue-navigation");
    const attempt = await world.seedReviewAttempt(issueId, runnerId, { baseSha, headSha });
    const attempts = await attemptsOf(issueId);
    expect(attempts[0]).toMatchObject({
      dispatchId: attempt.dispatchId,
      runnerId,
      state: "running",
    });
    const item = await queueItem(issueId);
    expect(item?.latestAttempt?.runnerId).toBe(runnerId);
    expect(item?.latestAttempt?.dispatchId).toBe(attempt.dispatchId);
    expect(item?.latestAttempt?.baseSha).toBe(baseSha);
    expect(item?.latestAttempt?.headSha).toBe(headSha);
    expect(item?.interruption?.attempt?.dispatchId).toBe(attempt.dispatchId);
    // Keep rows tidy if a review is interrupted while still open.
    const sessions = await world.database.db
      .select({ status: workSessions.status })
      .from(workSessions)
      .where(eq(workSessions.issueId, issueId));
    expect(sessions.some((row) => row.status === "active")).toBe(true);
    const notificationsForIssue = await world.database.db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.issueId, issueId), eq(notifications.kind, "review_result")));
    expect(notificationsForIssue).toHaveLength(0);
  });

  it("conforms queue projections to spec/review_queue.spock", async () => {
    const issueId = await reviewIssue("queue-trace");
    const trace = createTrace(await observeQueueTrace(issueId));
    await seedAndReport(issueId, { baseSha, headSha }, approvalBody("Trace approval."));
    trace.step("publish_approval", await observeQueueTrace(issueId));

    const failedAttempt = await world.seedReviewAttempt(issueId, runnerId, {
      baseSha,
      headSha,
    });
    await releaseWithoutReport(issueId, failedAttempt);
    trace.step("fail_latest", await observeQueueTrace(issueId));

    await seedAndReport(issueId, { baseSha, headSha }, changesBody("Trace changes."));
    trace.step("publish_changes", await observeQueueTrace(issueId));

    const edited = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { body: "Clarified requirements after both reports." },
    });
    expect(edited.status).toBe(200);
    trace.step("edit_requirements", await observeQueueTrace(issueId));

    const sentBack = await world.api(`/api/issues/${issueId}/send-back`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Start a new visit for the trace." },
    });
    expect(sentBack.status).toBe(200);
    const reopened = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { status: "review" },
    });
    expect(reopened.status).toBe(200);
    trace.step("new_visit", await observeQueueTrace(issueId));

    await world.seedPendingReviewAttempt(issueId, runnerId, { baseSha, headSha });
    trace.step("queue_latest", await observeQueueTrace(issueId));

    await expect(trace).toConformTo("spec/review_queue.spock", {
      model: "safe",
      requireAllFields: true,
    });

    // Running -> cancelled: stopping a live review keeps the issue in Review
    // and clears the interruption warning.
    const runningIssue = await reviewIssue("queue-trace-running");
    const runningTrace = createTrace(await observeQueueTrace(runningIssue));
    await world.seedReviewAttempt(runningIssue, runnerId, { baseSha, headSha });
    runningTrace.step("start_latest", await observeQueueTrace(runningIssue));
    const stopped = await world.api(`/api/issues/${runningIssue}/work-sessions/stop-request`, {
      method: "POST",
      cookie: world.cookie,
      body: { reason: "Trace running cancel" },
    });
    expect(stopped.status).toBe(200);
    runningTrace.step("cancel_latest", await observeQueueTrace(runningIssue));
    await expect(runningTrace).toConformTo("spec/review_queue.spock", {
      model: "safe",
      requireAllFields: true,
    });

    // Running -> uncertain: the unresolved dispatch remains visible and warns.
    const uncertainIssue = await reviewIssue("queue-trace-uncertain");
    const uncertainTrace = createTrace(await observeQueueTrace(uncertainIssue));
    const uncertainAttempt = await world.seedReviewAttempt(uncertainIssue, runnerId, {
      baseSha,
      headSha,
    });
    uncertainTrace.step("start_latest", await observeQueueTrace(uncertainIssue));
    await world.database.db
      .update(runnerDispatches)
      .set({ state: "uncertain", needsHumanResolution: true })
      .where(eq(runnerDispatches.id, uncertainAttempt.dispatchId));
    uncertainTrace.step("mark_uncertain", await observeQueueTrace(uncertainIssue));
    await expect(uncertainTrace).toConformTo("spec/review_queue.spock", {
      model: "safe",
      requireAllFields: true,
    });

    // Running -> expired: a lapsed lease is distinct from a failed or cancelled review.
    const expiredIssue = await reviewIssue("queue-trace-expired");
    const expiredTrace = createTrace(await observeQueueTrace(expiredIssue));
    const expiredAttempt = await world.seedReviewAttempt(expiredIssue, runnerId, {
      baseSha,
      headSha,
    });
    expiredTrace.step("start_latest", await observeQueueTrace(expiredIssue));
    await world.database.sql`
      update work_sessions set lease_expires_at = statement_timestamp() - interval '1 minute'
      where id = ${expiredAttempt.sessionId}
    `;
    await world.sweepSessions();
    expiredTrace.step("expire_latest", await observeQueueTrace(expiredIssue));
    await expect(expiredTrace).toConformTo("spec/review_queue.spock", {
      model: "safe",
      requireAllFields: true,
    });

    // Queued -> expired: an expired pending dispatch is expired, not cancelled.
    const queuedExpiredIssue = await reviewIssue("queue-trace-queued-expired");
    const queuedExpiredTrace = createTrace(await observeQueueTrace(queuedExpiredIssue));
    const queuedExpiredAttempt = await world.seedPendingReviewAttempt(
      queuedExpiredIssue,
      runnerId,
      { baseSha, headSha },
    );
    queuedExpiredTrace.step("queue_latest", await observeQueueTrace(queuedExpiredIssue));
    await world.database.sql`
      update runner_commands
      set created_at = statement_timestamp() - interval '2 hours',
          expires_at = statement_timestamp() - interval '1 minute'
      where dispatch_id = ${queuedExpiredAttempt.dispatchId} and kind = 'dispatch'
    `;
    const listed = await world.api(`/api/issues/${queuedExpiredIssue}/dispatches`, {
      cookie: world.cookie,
    });
    expect(listed.status).toBe(200);
    queuedExpiredTrace.step("expire_latest", await observeQueueTrace(queuedExpiredIssue));
    await expect(queuedExpiredTrace).toConformTo("spec/review_queue.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });
});
