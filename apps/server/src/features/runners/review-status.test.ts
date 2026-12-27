/**
 * #413: review history freshness, disagreement and the separate latest
 * attempt. Real server + Postgres + temporary Git checkouts; sequential
 * reports come from the guarded review-attempt fixture and the production
 * Runner process proves missing local objects only affect reruns.
 */
import { randomUUID } from "node:crypto";
import {
  IssueReviewContext,
  IssueReviewStatus,
  ReviewPreflight,
  ReviewPreflightStateResponse,
  ReviewReport,
} from "@orrery/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import { field, headCommit, LiveRunnerWorld, recordOf, str, until } from "./live-runner-fixture.ts";

let world: LiveRunnerWorld;
let runnerId: string;
let baseSha: string;
let headSha: string;
let headSha2: string;

beforeAll(async () => {
  world = await LiveRunnerWorld.start();
  const enrollment = await world.enroll("status-host");
  runnerId = await world.registerRunner(enrollment.credential);
  const checkout = await world.checkout("status-main");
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

async function statusOf(issueId: string): Promise<IssueReviewStatus> {
  const response = await world.api(`/api/issues/${issueId}/review-status`, {
    cookie: world.cookie,
  });
  if (response.status !== 200) {
    throw new Error(`status failed (${response.status}): ${JSON.stringify(response.body)}`);
  }
  return IssueReviewStatus.parse(response.body);
}

async function reviewIssue(title: string): Promise<string> {
  const issueId = await world.createIssue(`${title}-${randomUUID().slice(0, 8)}`);
  await world.moveToReview(issueId);
  return issueId;
}

async function seedAndReport(
  issueId: string,
  target: { baseSha: string; headSha: string },
  body: Record<string, unknown>,
): Promise<{ attempt: Awaited<ReturnType<typeof world.seedReviewAttempt>>; report: ReviewReport }> {
  const attempt = await world.seedReviewAttempt(issueId, runnerId, target);
  const submitted = await world.api(`/api/issues/${issueId}/work-sessions/report`, {
    method: "POST",
    token: attempt.reviewerToken,
    body,
  });
  if (submitted.status !== 201) {
    throw new Error(`report failed (${submitted.status}): ${JSON.stringify(submitted.body)}`);
  }
  return { attempt, report: ReviewReport.parse(submitted.body) };
}

async function waitReviewSupport(id: string): Promise<void> {
  await until(async () => {
    const found = (await world.fleet()).find((item) => str(field(item, "id")) === id);
    const catalog = recordOf(field(found, "harnessCatalog"));
    const support = recordOf(field(catalog, "reviewSupport"));
    const target = recordOf(field(support, "targetResolution"));
    return field(target, "supported") === true ? true : undefined;
  });
}

function latestAttemptLabel(status: IssueReviewStatus): string {
  const attempt = status.latestAttempt;
  if (attempt === null) return "NoAttempt";
  if (attempt.state === "reported") return "Reported";
  if (attempt.state === "failed" || attempt.state === "cancelled" || attempt.state === "expired") {
    return "Failed";
  }
  return "Running";
}

/** Observed state for spec/review_status.spock (M61). */
async function observeStatusTrace(issueId: string): Promise<Record<string, unknown>> {
  const status = await statusOf(issueId);
  const reports = status.reports;
  const newest = reports[0];
  const visitMatches =
    newest === undefined ||
    (status.openVisit !== null && status.openVisit.id === newest.report.snapshot.reviewVisitId);
  const comparisonMatches =
    newest === undefined ||
    status.currentComparison === null ||
    (status.currentComparison.baseSha === newest.report.snapshot.baseSha &&
      status.currentComparison.headSha === newest.report.snapshot.headSha);
  const requirementsMatches =
    newest === undefined ||
    newest.report.snapshot.requirementsRevisionId === status.currentRequirements.id;
  const approvalPresent = reports.some(
    (assessment) => assessment.report.recommendation === "recommend_approval",
  );
  const changesPresent = reports.some(
    (assessment) => assessment.report.recommendation === "request_changes",
  );
  return {
    visit_matches: visitMatches,
    comparison_matches: comparisonMatches,
    requirements_matches: requirementsMatches,
    newer_discussion: reports.some((assessment) => assessment.freshness.newerDiscussion),
    object_available: true,
    rerun_available: true,
    object_loss_outdated: false,
    report_present: reports.length > 0,
    approval_present: approvalPresent,
    changes_present: changesPresent,
    approval_current: reports.some(
      (assessment) =>
        assessment.report.recommendation === "recommend_approval" &&
        assessment.freshness.state === "current",
    ),
    changes_current: reports.some(
      (assessment) =>
        assessment.report.recommendation === "request_changes" &&
        assessment.freshness.state === "current",
    ),
    approval_visible: approvalPresent,
    changes_visible: changesPresent,
    disagreement: status.reviewersDisagree,
    latest_attempt: latestAttemptLabel(status),
  };
}

describe("review history freshness and disagreement (#413)", { timeout: 180_000 }, () => {
  it("derives freshness from the latest requirements, discussion and visits", async () => {
    const issueId = await world.createIssue(`freshness-${randomUUID().slice(0, 8)}`);
    const beforeReview = await world.api(`/api/issues/${issueId}/comments`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Before the visit starts." },
    });
    expect(beforeReview.status).toBe(201);
    await world.moveToReview(issueId);

    // Requirements change in the SAME open visit: the visit entry snapshot
    // stays at revision 1 while attempts and reports pin the latest revision 2.
    const edited = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { title: "Clarified requirements" },
    });
    expect(edited.status).toBe(200);
    const contextResponse = await world.api(`/api/issues/${issueId}/review-context`, {
      cookie: world.cookie,
    });
    expect(contextResponse.status).toBe(200);
    const context = IssueReviewContext.parse(contextResponse.body);
    expect(context.currentRequirements.revision).toBe(2);
    expect(context.visits[0]?.requirements.revision).toBe(1);
    expect(context.visits[0]?.requirementsChanged).toBe(true);

    const first = await seedAndReport(
      issueId,
      { baseSha, headSha },
      approvalBody("First looks good."),
    );
    let status = await statusOf(issueId);
    expect(status.currentRequirements.revision).toBe(2);
    expect(status.openVisit?.sequence).toBe(1);
    expect(status.currentComparison).toMatchObject({
      baseSha,
      headSha,
      source: "attempt",
    });
    expect(status.reports).toHaveLength(1);
    expect(status.reports[0]?.report.id).toBe(first.report.id);
    expect(status.reports[0]?.freshness).toMatchObject({
      state: "current",
      reasons: [],
      sameVisit: true,
      comparisonChanged: false,
      requirementsChanged: false,
      newerDiscussion: false,
      newerCommentCount: 0,
    });
    expect(status.reviewersDisagree).toBe(false);
    expect(status.latestAttempt?.dispatchId).toBe(first.attempt.dispatchId);
    expect(status.latestAttempt?.state).toBe("reported");

    // A later comment is newer discussion, not a changed requirement.
    const comment = await world.api(`/api/issues/${issueId}/comments`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Later discussion point." },
    });
    expect(comment.status).toBe(201);
    status = await statusOf(issueId);
    expect(status.reports[0]?.freshness).toMatchObject({
      state: "current",
      requirementsChanged: false,
      newerDiscussion: true,
      newerCommentCount: 1,
    });
    expect(status.reviewersDisagree).toBe(false);

    // A sequential independent report on the same comparison keeps both
    // opposing recommendations visible and flags disagreement.
    const second = await seedAndReport(
      issueId,
      { baseSha, headSha },
      changesBody("Second found a blocker."),
    );
    status = await statusOf(issueId);
    expect(status.reports).toHaveLength(2);
    const byId = new Map(status.reports.map((item) => [item.report.id, item]));
    expect(byId.get(first.report.id)?.freshness.state).toBe("current");
    expect(byId.get(second.report.id)?.freshness).toMatchObject({
      state: "current",
      newerDiscussion: true,
      requirementsChanged: false,
    });
    expect(new Set(status.reports.map((item) => item.report.recommendation))).toEqual(
      new Set(["recommend_approval", "request_changes"]),
    );
    expect(status.reviewersDisagree).toBe(true);

    // A newer failed attempt stays separate and never hides current reports.
    const failedAttempt = await world.seedReviewAttempt(issueId, runnerId, {
      baseSha,
      headSha,
    });
    const released = await world.api(`/api/issues/${issueId}/work-sessions/stop`, {
      method: "POST",
      token: failedAttempt.supervisorToken,
      body: { sessionId: failedAttempt.sessionId, outcome: "released" },
    });
    expect(released.status).toBe(200);
    status = await statusOf(issueId);
    expect(status.latestAttempt).toMatchObject({
      dispatchId: failedAttempt.dispatchId,
      state: "failed",
      reportId: null,
    });
    expect(status.reports).toHaveLength(2);
    expect(status.reports.map((item) => item.freshness.state)).toEqual(["current", "current"]);
    expect(status.reviewersDisagree).toBe(true);

    // Editing requirements outdates both reports but keeps them visible and
    // keeps newer discussion as its own advisory flag.
    const requirementsEdit = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { body: "New acceptance criteria." },
    });
    expect(requirementsEdit.status).toBe(200);
    status = await statusOf(issueId);
    expect(status.currentRequirements.revision).toBe(3);
    expect(status.reports.map((item) => item.freshness.state)).toEqual(["outdated", "outdated"]);
    expect(status.reports.map((item) => item.freshness.reasons)).toEqual([
      ["requirements_changed"],
      ["requirements_changed"],
    ]);
    expect(status.reports.map((item) => item.freshness.newerDiscussion)).toEqual([true, true]);
    expect(status.reports.map((item) => item.report.snapshot.requirementsRevision)).toEqual([2, 2]);
    expect(status.reviewersDisagree).toBe(false);
    expect(status.latestAttempt?.state).toBe("failed");

    // Leaving Review makes every report historical; re-entering starts a new
    // visit and a fresh report does not disagree with historical ones.
    const sendBack = await world.api(`/api/issues/${issueId}/send-back`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Needs another pass." },
    });
    expect(sendBack.status).toBe(200);
    status = await statusOf(issueId);
    expect(status.openVisit).toBeNull();
    expect(status.reports.map((item) => item.freshness.state)).toEqual([
      "historical",
      "historical",
    ]);
    expect(status.reports.map((item) => item.freshness.reasons)).toEqual([
      ["earlier_visit"],
      ["earlier_visit"],
    ]);
    expect(status.reviewersDisagree).toBe(false);

    const backToReview = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { status: "review" },
    });
    expect(backToReview.status).toBe(200);
    status = await statusOf(issueId);
    expect(status.openVisit?.sequence).toBe(2);
    expect(status.reports.map((item) => item.freshness.state)).toEqual([
      "historical",
      "historical",
    ]);

    const third = await seedAndReport(
      issueId,
      { baseSha, headSha },
      approvalBody("Fresh visit approval."),
    );
    status = await statusOf(issueId);
    expect(status.reports).toHaveLength(3);
    expect(status.reports[0]?.report.id).toBe(third.report.id);
    expect(status.reports[0]?.freshness.state).toBe("current");
    expect(status.reports.slice(1).map((item) => item.freshness.state)).toEqual([
      "historical",
      "historical",
    ]);
    expect(status.reviewersDisagree).toBe(false);
  });

  it("marks a report outdated when the selected comparison changes", async () => {
    const issueId = await reviewIssue("comparison");
    const first = await seedAndReport(
      issueId,
      { baseSha, headSha },
      approvalBody("First comparison approved."),
    );
    let status = await statusOf(issueId);
    expect(status.reports[0]?.freshness.state).toBe("current");
    expect(status.currentComparison).toMatchObject({
      baseSha,
      headSha,
      source: "attempt",
    });

    const second = await seedAndReport(
      issueId,
      { baseSha, headSha: headSha2 },
      changesBody("Second comparison has a blocker."),
    );
    status = await statusOf(issueId);
    expect(status.currentComparison).toMatchObject({
      baseSha,
      headSha: headSha2,
      source: "attempt",
    });
    expect(status.reports).toHaveLength(2);
    expect(status.reports[0]?.report.id).toBe(second.report.id);
    expect(status.reports[0]?.freshness).toMatchObject({
      state: "current",
      comparisonChanged: false,
    });
    expect(status.reports[1]?.report.id).toBe(first.report.id);
    expect(status.reports[1]?.freshness).toMatchObject({
      state: "outdated",
      reasons: ["comparison_changed"],
      comparisonChanged: true,
      requirementsChanged: false,
    });
    expect(new Set(status.reports.map((item) => item.report.recommendation))).toEqual(
      new Set(["recommend_approval", "request_changes"]),
    );
    expect(status.reviewersDisagree).toBe(false);
  });

  it("keeps opposing current reports and the latest attempt intact when commits disappear", async () => {
    const primary = await world.checkout("missing-primary");
    const missingBase = headCommit(primary);
    const peer = await world.cloneCheckout("missing-peer", primary);
    const missingHead = await world.commit(primary, "feature.txt", "local only\n");

    const issueId = await reviewIssue("missing-objects");
    const approval = await seedAndReport(
      issueId,
      { baseSha: missingBase, headSha: missingHead },
      approvalBody("Approved before teardown."),
    );
    const changes = await seedAndReport(
      issueId,
      { baseSha: missingBase, headSha: missingHead },
      changesBody("Changes requested before teardown."),
    );
    let status = await statusOf(issueId);
    expect(status.reports.map((item) => item.freshness.state)).toEqual(["current", "current"]);
    expect(status.reports.map((item) => item.report.recommendation)).toEqual([
      "request_changes",
      "recommend_approval",
    ]);
    expect(status.reviewersDisagree).toBe(true);
    expect(status.latestAttempt).toMatchObject({
      dispatchId: changes.attempt.dispatchId,
      state: "reported",
      recommendation: "request_changes",
    });
    expect(status.reports.map((item) => item.report.id)).toEqual([
      changes.report.id,
      approval.report.id,
    ]);

    // A live Runner on the peer checkout cannot resolve the local commit.
    const peerEnrollment = await world.enroll(`peer-${randomUUID().slice(0, 8)}`);
    const peerRunner = await world.startRunner({
      checkout: peer,
      enrollment: peerEnrollment,
      name: `status-peer-${randomUUID().slice(0, 8)}`,
    });
    await waitReviewSupport(peerRunner.runnerId);
    const preview = await world.api(`/api/issues/${issueId}/review-preflight`, {
      method: "POST",
      cookie: world.cookie,
      body: {
        runnerId: peerRunner.runnerId,
        target: { kind: "manual", base: missingBase, head: missingHead },
      },
    });
    expect(preview.status).toBe(201);
    const pending = ReviewPreflight.parse(preview.body);
    const failed = await until(async () => {
      const response = await world.api(`/api/issues/${issueId}/review-preflight`, {
        cookie: world.cookie,
      });
      if (response.status !== 200) return undefined;
      const state = ReviewPreflightStateResponse.parse(response.body);
      const found = state.preflights.find((item) => item.id === pending.id);
      return found?.state === "failed" ? found : undefined;
    }, 30_000);
    expect(failed).toMatchObject({
      state: "failed",
      failureReason: "target_not_found",
      failureSide: "head",
    });

    // Missing objects affect the rerun only; reports and exchange stay put.
    status = await statusOf(issueId);
    expect(status.currentComparison).toMatchObject({
      baseSha: missingBase,
      headSha: missingHead,
      source: "attempt",
    });
    expect(status.reports.map((item) => item.freshness.state)).toEqual(["current", "current"]);
    expect(status.reports.map((item) => item.report.recommendation)).toEqual([
      "request_changes",
      "recommend_approval",
    ]);
    expect(status.reviewersDisagree).toBe(true);
    expect(status.latestAttempt?.dispatchId).toBe(changes.attempt.dispatchId);
  });

  it("conforms sequential report and comparison-change traces to spec/review_status.spock", async () => {
    const issueA = await reviewIssue("trace-freshness");
    const traceA = createTrace(await observeStatusTrace(issueA));
    await seedAndReport(issueA, { baseSha, headSha }, approvalBody("Approval on record."));
    traceA.step("publish_approval", await observeStatusTrace(issueA));
    await seedAndReport(issueA, { baseSha, headSha }, changesBody("Changes on record."));
    traceA.step("publish_changes", await observeStatusTrace(issueA));

    const comment = await world.api(`/api/issues/${issueA}/comments`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "One more comment after both reports." },
    });
    expect(comment.status).toBe(201);
    traceA.step("post_comment", await observeStatusTrace(issueA));

    const edit = await world.api(`/api/issues/${issueA}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { title: "Edited after reports" },
    });
    expect(edit.status).toBe(200);
    traceA.step("edit_requirements", await observeStatusTrace(issueA));

    const sendBack = await world.api(`/api/issues/${issueA}/send-back`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: "Starting a new visit." },
    });
    expect(sendBack.status).toBe(200);
    const reopen = await world.api(`/api/issues/${issueA}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { status: "review" },
    });
    expect(reopen.status).toBe(200);
    traceA.step("new_visit", await observeStatusTrace(issueA));
    await expect(traceA).toConformTo("spec/review_status.spock", {
      model: "safe",
      requireAllFields: true,
    });

    const issueB = await reviewIssue("trace-comparison");
    const traceB = createTrace(await observeStatusTrace(issueB));
    await seedAndReport(
      issueB,
      { baseSha, headSha },
      approvalBody("Approval before comparison change."),
    );
    traceB.step("publish_approval", await observeStatusTrace(issueB));
    await seedAndReport(
      issueB,
      { baseSha, headSha },
      changesBody("Changes before comparison change."),
    );
    traceB.step("publish_changes", await observeStatusTrace(issueB));

    const failedAttempt = await world.seedReviewAttempt(issueB, runnerId, {
      baseSha,
      headSha,
    });
    const released = await world.api(`/api/issues/${issueB}/work-sessions/stop`, {
      method: "POST",
      token: failedAttempt.supervisorToken,
      body: { sessionId: failedAttempt.sessionId, outcome: "released" },
    });
    expect(released.status).toBe(200);
    traceB.step("fail_latest_attempt", await observeStatusTrace(issueB));

    await world.seedPendingReviewAttempt(issueB, runnerId, {
      baseSha,
      headSha: headSha2,
    });
    traceB.step("select_other_comparison", await observeStatusTrace(issueB));
    await expect(traceB).toConformTo("spec/review_status.spock", {
      model: "safe",
      requireAllFields: true,
    });
  });

  it("fences status reads by issue visibility, Trash and reviewer scope", async () => {
    const issueId = await reviewIssue("status-auth");
    const attempt = await world.seedReviewAttempt(issueId, runnerId, {
      baseSha,
      headSha,
    });
    const anonymous = await world.api(`/api/issues/${issueId}/review-status`);
    expect(anonymous.status).toBe(401);
    const missing = await world.api(`/api/issues/${randomUUID()}/review-status`, {
      cookie: world.cookie,
    });
    expect(missing.status).toBe(404);

    const reviewerRead = await world.api(`/api/issues/${issueId}/review-status`, {
      token: attempt.reviewerToken,
    });
    expect(reviewerRead.status).toBe(403);
    expect(field(reviewerRead.body, "code")).toBe("dispatch_forbidden");

    const humanRead = await world.api(`/api/issues/${issueId}/review-status`, {
      cookie: world.cookie,
    });
    expect(humanRead.status).toBe(200);
    const humanStatus = IssueReviewStatus.parse(humanRead.body);
    expect(humanStatus.latestAttempt?.state).toBe("running");

    const otherIssueId = await reviewIssue("status-other");
    const forbidden = await world.api(`/api/issues/${otherIssueId}/review-status`, {
      token: attempt.reviewerToken,
    });
    expect(forbidden.status).toBe(403);
    expect(field(forbidden.body, "code")).toBe("dispatch_forbidden");

    const trashed = await world.api(`/api/issues/${otherIssueId}`, {
      method: "DELETE",
      cookie: world.cookie,
    });
    expect(trashed.status).toBe(204);
    const hidden = await world.api(`/api/issues/${otherIssueId}/review-status`, {
      cookie: world.cookie,
    });
    expect(hidden.status).toBe(404);
    const restored = await world.api(`/api/issues/${otherIssueId}/restore`, {
      method: "POST",
      cookie: world.cookie,
    });
    expect(restored.status).toBe(200);
    const visible = await statusOf(otherIssueId);
    expect(visible.openVisit?.sequence).toBe(1);
    expect(visible.reports).toHaveLength(0);
  });
});
