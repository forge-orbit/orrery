/**
 * #411: live production review integration. One real `orrery-runner start`
 * process proves a confined tool-only ACP prompt, progress updates, report
 * publication and reconciliation over the public gate-enabled path (no
 * integration-only seed). A second non-executing host exercises production
 * dispatch/acceptance validation and real Postgres races.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import {
  DispatchAcceptance,
  ReviewAttemptsResponse,
  ReviewPreflight,
  ReviewPreflightStateResponse,
  ReviewReportStatus,
  ReviewReportsResponse,
  ReviewTargetConfirmation,
  type HarnessCatalog,
} from "@orrery/contract";
import {
  dispatchTokens,
  fixDispatchLinks,
  notifications,
  projectActivity,
  reviewAttemptContexts,
  reviewAttemptTerminations,
  reviewPreflightConfirmations,
  runnerCommands,
  runnerDispatches,
  workSessions,
} from "../../db/schema.ts";
import {
  field,
  list,
  LiveRunnerWorld,
  headCommit,
  recordOf,
  STUB_ACP_PATH,
  str,
  until,
  type LiveCheckout,
  type LiveEnrollment,
  type LiveRunnerProcess,
} from "./live-runner-fixture.ts";

let world: LiveRunnerWorld;
let checkout: LiveCheckout;
let runner: LiveRunnerProcess;
let enrollment: LiveEnrollment;
let baseSha: string;
let headSha: string;
let reviewModel: string;

const secret = (prefix: string): string => `${prefix}_${randomBytes(6).toString("hex")}`;

const reviewHarnesses = () => ({
  harnesses: [
    {
      id: "review-stub",
      displayName: "Review stub",
      command: process.execPath,
      args: [STUB_ACP_PATH],
      review: { integration: "tool-only", readOnlyPaths: [STUB_ACP_PATH] },
    },
  ],
});

function reviewCatalog(harnessId: string, modelId: string): HarnessCatalog {
  const probedAt = new Date().toISOString();
  return {
    probedAt,
    reviewSupport: {
      version: 1,
      targetResolution: { version: 1, supported: true },
    },
    harnesses: [
      {
        id: harnessId,
        displayName: "Review stub",
        defaultModel: modelId,
        models: [{ id: modelId, reasoningDiscovery: "known", supportedEfforts: ["low", "high"] }],
        probedAt,
        reviewSupport: {
          version: 1,
          inspection: {
            version: 1,
            supported: true,
            mode: "tool_only",
            backend: "bubblewrap",
            network: "isolated",
            denialVerified: true,
          },
        },
      },
    ],
  };
}

async function waitForReviewRunner(runnerId: string): Promise<void> {
  await until(async () => {
    const found = (await world.fleet()).find((item) => str(field(item, "id")) === runnerId);
    if (found === undefined) return undefined;
    const catalog = recordOf(field(found, "harnessCatalog"));
    const support = recordOf(field(catalog, "reviewSupport"));
    const target = recordOf(field(support, "targetResolution"));
    const harnesses = list(field(catalog, "harnesses"));
    const entry = recordOf(harnesses.find((item) => recordOf(item)?.id === "review-stub"));
    const harnessSupport = recordOf(field(entry, "reviewSupport"));
    const inspection = recordOf(field(harnessSupport, "inspection"));
    const models = list(field(entry, "models"));
    const modelId = str(field(recordOf(models[0]), "id"));
    if (
      target !== undefined &&
      field(target, "supported") === true &&
      inspection !== undefined &&
      field(inspection, "supported") === true &&
      field(inspection, "denialVerified") === true &&
      modelId !== ""
    ) {
      reviewModel = modelId;
      return true;
    }
    return undefined;
  }, 120_000);
}

async function newReviewIssue(
  title: string,
  body?: string,
  discussionComment?: string,
): Promise<string> {
  const created = await world.api(`/api/projects/${world.projectId}/issues`, {
    method: "POST",
    cookie: world.cookie,
    body: { title, ...(body === undefined ? {} : { body }) },
  });
  if (created.status !== 201) {
    throw new Error(`issue failed: ${created.status} ${JSON.stringify(created.body)}`);
  }
  const issueId = str(field(created.body, "id"));
  if (discussionComment !== undefined) {
    const comment = await world.api(`/api/issues/${issueId}/comments`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: discussionComment },
    });
    if (comment.status !== 201) {
      throw new Error(`comment failed: ${comment.status} ${JSON.stringify(comment.body)}`);
    }
  }
  await world.moveToReview(issueId);
  return issueId;
}

async function previewAndConfirm(
  issueId: string,
  runnerId: string,
  base: string,
  head: string,
): Promise<ReviewTargetConfirmation> {
  const created = await world.api(`/api/issues/${issueId}/review-preflight`, {
    method: "POST",
    cookie: world.cookie,
    body: { runnerId, target: { kind: "manual", base, head } },
  });
  if (created.status !== 201) {
    throw new Error(`preview failed: ${created.status} ${JSON.stringify(created.body)}`);
  }
  const pending = ReviewPreflight.parse(created.body);
  const resolved = await until(async () => {
    const stateResponse = await world.api(`/api/issues/${issueId}/review-preflight`, {
      cookie: world.cookie,
    });
    if (stateResponse.status !== 200) return undefined;
    const state = ReviewPreflightStateResponse.parse(stateResponse.body);
    const item = state.preflights.find((candidate) => candidate.id === pending.id);
    return item !== undefined && item.state !== "pending" ? item : undefined;
  }, 30_000);
  expect(resolved.state).toBe("resolved");
  const confirmed = await world.api(
    `/api/issues/${issueId}/review-preflight/${resolved.id}/confirm`,
    {
      method: "POST",
      cookie: world.cookie,
      body: {
        runnerId,
        reviewVisitId: resolved.reviewVisitId,
        requirementsRevisionId: resolved.requirementsRevisionId,
        baseCommit: resolved.baseCommit!,
        headCommit: resolved.headCommit!,
      },
    },
  );
  expect(confirmed.status).toBe(200);
  return ReviewTargetConfirmation.parse(confirmed.body);
}

async function createReviewDispatch(
  issueId: string,
  input: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  return await world.api(`/api/issues/${issueId}/dispatches`, {
    method: "POST",
    cookie: world.cookie,
    body: input,
  });
}

async function acceptDispatch(
  runnerId: string,
  dispatchId: string,
  credential: string,
): Promise<{ status: number; body: unknown }> {
  return await world.api(`/api/runners/${runnerId}/dispatches/${dispatchId}/accept`, {
    method: "POST",
    token: credential,
  });
}

async function expectRefusedReviewSettled(
  issueId: string,
  dispatchId: string,
  options: { active?: boolean } = {},
): Promise<void> {
  const terminations = await world.database.db
    .select({ reason: reviewAttemptTerminations.reason })
    .from(reviewAttemptTerminations)
    .where(eq(reviewAttemptTerminations.dispatchId, dispatchId));
  expect(terminations).toEqual([{ reason: "failed" }]);
  const activities = await world.database.db
    .select({ type: projectActivity.type })
    .from(projectActivity)
    .where(eq(projectActivity.issueId, issueId));
  expect(activities.map((row) => row.type)).toContain("issue_review_failed");
  const resultNotifications = (
    await world.database.db
      .select({ humanId: notifications.humanId, kind: notifications.kind })
      .from(notifications)
      .where(eq(notifications.issueId, issueId))
  ).filter((row) => row.kind === "review_result");
  expect(resultNotifications.map((row) => row.humanId)).toEqual([world.adminHumanId]);
  const commands = await world.database.db
    .select({ kind: runnerCommands.kind, ackedAt: runnerCommands.ackedAt })
    .from(runnerCommands)
    .where(eq(runnerCommands.dispatchId, dispatchId));
  const dispatchCommands = commands.filter((row) => row.kind === "dispatch");
  const cancelCommands = commands.filter((row) => row.kind === "cancel");
  const outboxSettled =
    options.active === true
      ? cancelCommands.length === 1
      : dispatchCommands.length > 0 && dispatchCommands.every((row) => row.ackedAt !== null);
  expect(outboxSettled).toBe(true);
}

interface FakeHost {
  enrollment: LiveEnrollment;
  runnerId: string;
  harnessId: string;
  model: string;
}

async function startFakeHost(name: string): Promise<FakeHost> {
  const enrolled = await world.enroll(name);
  const harnessId = `race-review-${randomBytes(3).toString("hex")}`;
  const catalog = reviewCatalog(harnessId, "race-model");
  const registered = await world.api("/api/runners/register", {
    method: "POST",
    token: enrolled.credential,
    body: {
      workspaceId: world.workspaceId,
      projectId: world.projectId,
      agentId: world.agentId,
      repoFingerprint: randomBytes(32).toString("hex"),
      capabilities: [],
      harnessCatalog: catalog,
    },
  });
  if (registered.status !== 201) {
    throw new Error(
      `fake runner register failed: ${registered.status} ${JSON.stringify(registered.body)}`,
    );
  }
  const runnerId = str(field(registered.body, "id"));
  const beat = await world.api(`/api/runners/${runnerId}/heartbeat`, {
    method: "POST",
    token: enrolled.credential,
    body: { activeSlotCount: 0 },
  });
  if (beat.status !== 200) {
    throw new Error(`fake runner heartbeat failed: ${beat.status} ${JSON.stringify(beat.body)}`);
  }
  return { enrollment: enrolled, runnerId, harnessId, model: "race-model" };
}

async function settleFakePreflight(
  fake: FakeHost,
  issueId: string,
): Promise<ReviewTargetConfirmation> {
  const preview = await world.api(`/api/issues/${issueId}/review-preflight`, {
    method: "POST",
    cookie: world.cookie,
    body: {
      runnerId: fake.runnerId,
      target: { kind: "manual", base: baseSha, head: headSha },
    },
  });
  expect(preview.status).toBe(201);
  const pending = ReviewPreflight.parse(preview.body);
  const result = await world.api(
    `/api/runners/${fake.runnerId}/review-preflights/${pending.id}/result`,
    {
      method: "POST",
      token: fake.enrollment.credential,
      body: {
        state: "resolved",
        baseCommit: baseSha,
        headCommit: headSha,
        fileCount: 1,
        additions: 1,
        deletions: 0,
        files: [
          { path: "feature.txt", status: "modified", additions: 1, deletions: 0, binary: false },
        ],
      },
    },
  );
  expect(result.status).toBe(200);
  const resolved = ReviewPreflight.parse(result.body);
  const confirmed = await world.api(
    `/api/issues/${issueId}/review-preflight/${resolved.id}/confirm`,
    {
      method: "POST",
      cookie: world.cookie,
      body: {
        runnerId: fake.runnerId,
        reviewVisitId: resolved.reviewVisitId,
        requirementsRevisionId: resolved.requirementsRevisionId,
        baseCommit: baseSha,
        headCommit: headSha,
      },
    },
  );
  expect(confirmed.status).toBe(200);
  return ReviewTargetConfirmation.parse(confirmed.body);
}

async function observeDispatchTrace(row: Record<string, unknown>) {
  const dispatchId = str(field(row, "id"));
  const [stored] = await world.database.db
    .select({
      state: runnerDispatches.state,
      acceptedAt: runnerDispatches.acceptedAt,
      endedAt: runnerDispatches.endedAt,
    })
    .from(runnerDispatches)
    .where(eq(runnerDispatches.id, dispatchId))
    .limit(1);
  if (stored === undefined) throw new Error(`trace dispatch missing: ${dispatchId}`);
  const states: Record<string, string> = {
    pending: "Pending",
    active: "Active",
    uncertain: "Uncertain",
    ended: "Ended",
  };
  const dispatchState = states[stored.state];
  if (dispatchState === undefined) {
    throw new Error(`unexpected trace dispatch state: ${stored.state}`);
  }
  const [expiredCommand] = await world.database.db
    .select({ id: runnerCommands.id })
    .from(runnerCommands)
    .where(
      and(
        eq(runnerCommands.dispatchId, dispatchId),
        eq(runnerCommands.kind, "dispatch"),
        sql`${runnerCommands.expiresAt} <= statement_timestamp()`,
      ),
    )
    .limit(1);
  const tokens = await world.database.db
    .select({ revokedAt: dispatchTokens.revokedAt })
    .from(dispatchTokens)
    .where(eq(dispatchTokens.dispatchId, dispatchId));
  const [fixLink] = await world.database.db
    .select({ dispatchId: fixDispatchLinks.dispatchId })
    .from(fixDispatchLinks)
    .where(eq(fixDispatchLinks.dispatchId, dispatchId))
    .limit(1);
  return {
    dispatch_state: dispatchState,
    accepted_at: stored.acceptedAt !== null,
    ended_at: stored.endedAt !== null,
    token:
      tokens.length === 0
        ? "NoToken"
        : tokens.some((token) => token.revokedAt === null)
          ? "ActiveToken"
          : "RevokedToken",
    command_expired:
      (stored.state === "pending" || (stored.state === "ended" && stored.acceptedAt === null)) &&
      expiredCommand !== undefined,
    fix_start: fixLink !== undefined,
  };
}

beforeAll(async () => {
  world = await LiveRunnerWorld.start({ reviewInspection: true, integrationReviewAttempts: false });
  checkout = await world.checkout("review-live");
  baseSha = headCommit(checkout);
  headSha = await world.commit(checkout, "feature.txt", "guarded\n", "add feature guard");

  enrollment = await world.enroll("review-live-host");
  runner = await world.startRunner({
    checkout,
    enrollment,
    name: "review-live-runner",
    concurrency: 1,
    harness: "review-stub",
    harnesses: reviewHarnesses(),
  });
  await waitForReviewRunner(runner.runnerId);
}, 180_000);

afterAll(async () => {
  await world?.close();
});

describe("production review delegation (#411)", { timeout: 180_000 }, () => {
  it("runs a confined review prompt, reports progress, publishes the report and leaves the issue in Review", async () => {
    const title = `Harden the boundary ${secret("EARLIER_REPORT")}`;
    const comment = secret("SECRET_DISCUSSION");
    const issueId = await newReviewIssue(title, "Reject revoked credentials.\nKeep compatibility.");
    // Posted after entering Review but before delegating: dispatch must freeze
    // this comment into the prompt, not the visit-entry boundary.
    const lateComment = await world.api(`/api/issues/${issueId}/comments`, {
      method: "POST",
      cookie: world.cookie,
      body: { body: comment },
    });
    expect(lateComment.status).toBe(201);
    const confirmation = await previewAndConfirm(issueId, runner.runnerId, baseSha, headSha);

    const created = await createReviewDispatch(issueId, {
      runnerId: runner.runnerId,
      purpose: "review",
      reviewConfirmationId: confirmation.id,
      harness: "review-stub",
      model: reviewModel,
      effort: "high",
      mode: "inspect",
    });
    expect(created.status).toBe(201);
    expect(field(created.body, "purpose")).toBe("review");

    const report = await until(async () => {
      const response = await world.api(`/api/issues/${issueId}/review-reports`, {
        cookie: world.cookie,
      });
      if (response.status !== 200) return undefined;
      const reports = ReviewReportsResponse.parse(response.body);
      return reports.length > 0 ? reports[0] : undefined;
    }, 60_000);

    expect(report).toBeDefined();
    expect(report.mode).toBe("inspect");
    expect(report.testsNotRun).toBe(true);
    expect(report.recommendation).toBe("request_changes");
    expect(report.summary).toContain(title);
    expect(report.summary).toContain(comment);
    expect(report.summary).toContain(headSha);
    expect(report.summary).toMatch(/EARLIER_REPORT_/);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      id: "stub-finding",
      severity: "minor",
      path: "feature.txt",
      line: 1,
    });
    expect(report.limitations.join(" ")).toContain("Tests not run");
    expect(report.missingContent.join(" ")).toContain("Tests not run");
    expect(report.observedChecks).toEqual([]);
    expect(report.reviewer.harness).toBe("review-stub");
    expect(report.reviewer.model).toBe(reviewModel);
    expect(report.snapshot).toMatchObject({
      baseSha,
      headSha,
      requirementsTitle: title,
      requirementsBody: "Reject revoked credentials.\nKeep compatibility.",
    });

    expect(await world.issueStatus(issueId)).toBe("review");
    const attemptsResponse = await world.api(`/api/issues/${issueId}/review-attempts`, {
      cookie: world.cookie,
    });
    expect(attemptsResponse.status).toBe(200);
    const attempts = ReviewAttemptsResponse.parse(attemptsResponse.body);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      state: "reported",
      terminationReason: null,
      recommendation: "request_changes",
      reportId: report.id,
      agentId: world.agentId,
      baseSha,
      headSha,
      mode: "inspect",
    });

    const sessions = await world.sessionsOf(issueId);
    expect(sessions).toHaveLength(1);
    const session = recordOf(sessions[0]) ?? {};
    expect(field(session, "purpose")).toBe("review");
    expect(field(session, "status")).toBe("completed");
    expect(str(field(session, "progress"))).toMatch(
      /Reviewing pinned comparison|Publishing review report/,
    );

    // The host status route reconciles the published report for the runner.
    const status = await world.api(
      `/api/runners/${runner.runnerId}/dispatches/${str(field(created.body, "id"))}/review-status`,
      { token: enrollment.credential },
    );
    expect(status.status).toBe(200);
    expect(ReviewReportStatus.parse(status.body)).toMatchObject({
      state: "reported",
      terminationReason: null,
      report: { id: report.id },
    });

    // A second independent review uses a clean requirements revision and must
    // never see the earlier report's text or marker in its frozen prompt.
    const cleanTitle = `Clean follow-up ${randomUUID()}`;
    const edited = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { title: cleanTitle },
    });
    expect(edited.status).toBe(200);
    const secondConfirmation = await previewAndConfirm(issueId, runner.runnerId, baseSha, headSha);
    const secondCreated = await createReviewDispatch(issueId, {
      runnerId: runner.runnerId,
      purpose: "review",
      reviewConfirmationId: secondConfirmation.id,
      harness: "review-stub",
      model: reviewModel,
      effort: "high",
      mode: "inspect",
    });
    expect(secondCreated.status).toBe(201);
    const reports = await until(async () => {
      const response = await world.api(`/api/issues/${issueId}/review-reports`, {
        cookie: world.cookie,
      });
      if (response.status !== 200) return undefined;
      const parsed = ReviewReportsResponse.parse(response.body);
      return parsed.length >= 2 ? parsed : undefined;
    }, 60_000);
    const secondReport = reports.find((entry) => entry.snapshot.requirementsTitle === cleanTitle);
    expect(secondReport).toBeDefined();
    expect(secondReport!.summary).toContain(cleanTitle);
    expect(secondReport!.summary).toContain(comment);
    expect(secondReport!.summary).not.toMatch(/EARLIER_REPORT_/);
  });

  it("refuses missing confirmation, verify mode, unsupported model and obsolete confirmation before queueing", async () => {
    const issueId = await newReviewIssue(`validation ${randomUUID()}`);
    const confirmation = await previewAndConfirm(issueId, runner.runnerId, baseSha, headSha);

    const missing = await createReviewDispatch(issueId, {
      runnerId: runner.runnerId,
      purpose: "review",
      harness: "review-stub",
      model: reviewModel,
    });
    expect(missing.status).toBe(409);
    expect(str(field(missing.body, "code"))).toBe("review_confirmation_required");

    const verify = await createReviewDispatch(issueId, {
      runnerId: runner.runnerId,
      purpose: "review",
      reviewConfirmationId: confirmation.id,
      harness: "review-stub",
      model: reviewModel,
      mode: "verify",
      checkIds: ["unit"],
    });
    expect(verify.status).toBe(409);
    expect(str(field(verify.body, "code"))).toBe("review_verification_unavailable");

    const badModel = await createReviewDispatch(issueId, {
      runnerId: runner.runnerId,
      purpose: "review",
      reviewConfirmationId: confirmation.id,
      harness: "review-stub",
      model: "not-reported-model",
    });
    expect(badModel.status).toBe(409);
    expect(str(field(badModel.body, "code"))).toBe("review_capability_unsupported");

    const missingModel = await createReviewDispatch(issueId, {
      runnerId: runner.runnerId,
      purpose: "review",
      reviewConfirmationId: confirmation.id,
      harness: "review-stub",
    });
    expect(missingModel.status).toBe(409);
    expect(str(field(missingModel.body, "code"))).toBe("review_capability_unsupported");

    const missingHarness = await createReviewDispatch(issueId, {
      runnerId: runner.runnerId,
      purpose: "review",
      reviewConfirmationId: confirmation.id,
      model: reviewModel,
    });
    expect(missingHarness.status).toBe(409);
    expect(str(field(missingHarness.body, "code"))).toBe("review_capability_unsupported");

    // Editing the title changes the requirements revision; the old confirmation
    // cannot start a review and the issue stays in Review.
    const edited = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { title: `changed ${randomUUID()}` },
    });
    expect(edited.status).toBe(200);
    const obsolete = await createReviewDispatch(issueId, {
      runnerId: runner.runnerId,
      purpose: "review",
      reviewConfirmationId: confirmation.id,
      harness: "review-stub",
      model: reviewModel,
    });
    expect(obsolete.status).toBe(409);
    expect(str(field(obsolete.body, "code"))).toBe("review_confirmation_obsolete");
    expect(await world.issueStatus(issueId)).toBe("review");
  });

  it("queues the production review context from the latest requirements revision, not the visit entry", async () => {
    const fake = await startFakeHost("latest-rev-host");
    const initialTitle = `before edit ${randomUUID()}`;
    const latestTitle = `after edit ${randomUUID()}`;
    const issueId = await newReviewIssue(initialTitle, "Initial body.");
    const edited = await world.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { title: latestTitle, body: "Latest body." },
    });
    expect(edited.status).toBe(200);
    const confirmation = await settleFakePreflight(fake, issueId);
    const created = await createReviewDispatch(issueId, {
      runnerId: fake.runnerId,
      purpose: "review",
      reviewConfirmationId: confirmation.id,
      harness: fake.harnessId,
      model: fake.model,
    });
    expect(created.status).toBe(201);
    const dispatchId = str(field(created.body, "id"));
    const [queuedContext] = await world.database.db
      .select({ requirementsRevisionId: reviewAttemptContexts.requirementsRevisionId })
      .from(reviewAttemptContexts)
      .where(eq(reviewAttemptContexts.dispatchId, dispatchId))
      .limit(1);
    expect(queuedContext?.requirementsRevisionId).toBe(confirmation.requirementsRevisionId);
    const accepted = await acceptDispatch(fake.runnerId, dispatchId, fake.enrollment.credential);
    expect(accepted.status).toBe(200);
    const acceptance = DispatchAcceptance.parse(accepted.body);
    expect(acceptance.review?.context.requirementsTitle).toBe(latestTitle);
    expect(acceptance.review?.context.requirementsBody).toBe("Latest body.");
    expect(acceptance.review?.context.requirementsRevision).toBeGreaterThan(1);
    // Deleting the bound confirmation cascades the immutable context instead
    // of issuing an UPDATE that the immutability trigger rejects.
    await world.database.db
      .delete(reviewPreflightConfirmations)
      .where(eq(reviewPreflightConfirmations.id, confirmation.id));
    const afterDelete = await world.database.db
      .select({ id: reviewAttemptContexts.id })
      .from(reviewAttemptContexts)
      .where(eq(reviewAttemptContexts.dispatchId, dispatchId));
    expect(afterDelete).toHaveLength(0);
  });

  it("serializes concurrent production starts, human interruption, expiry and access loss", async () => {
    const fake = await startFakeHost("race-host");

    // Two concurrent delegates with the same confirmed pair: one pending
    // Dispatch only.
    const issueId = await newReviewIssue(`race start ${randomUUID()}`);
    const confirmation = await settleFakePreflight(fake, issueId);
    const body = {
      runnerId: fake.runnerId,
      purpose: "review",
      reviewConfirmationId: confirmation.id,
      harness: fake.harnessId,
      model: fake.model,
    };
    const results = await Promise.all([
      createReviewDispatch(issueId, body),
      createReviewDispatch(issueId, body),
    ]);
    expect(results.map((item) => item.status).toSorted((a, b) => a - b)).toEqual([201, 409]);
    const created = results.find((item) => item.status === 201)!;
    const dispatchId = str(field(created.body, "id"));

    // A human leaving Review races acceptance: either the pending Dispatch is
    // ended by the issue change or it is accepted then immediately interrupted
    // by the same transaction. The final state always leaves no live review.
    const [raceAccept, patched] = await Promise.all([
      acceptDispatch(fake.runnerId, dispatchId, fake.enrollment.credential),
      world.api(`/api/issues/${issueId}`, {
        method: "PATCH",
        cookie: world.cookie,
        body: { status: "todo" },
      }),
    ]);
    expect(patched.status).toBe(200);
    expect([200, 409]).toContain(raceAccept.status);
    expect(await world.issueStatus(issueId)).toBe("todo");
    const sessionsForIssue = await world.database.db
      .select({ id: workSessions.id, status: workSessions.status })
      .from(workSessions)
      .where(eq(workSessions.issueId, issueId));
    expect(sessionsForIssue.some((row) => row.status === "active")).toBe(false);
    const tokensForIssue = await world.database.db
      .select({ id: dispatchTokens.id, revokedAt: dispatchTokens.revokedAt })
      .from(dispatchTokens)
      .where(eq(dispatchTokens.issueId, issueId));
    expect(tokensForIssue.every((token) => token.revokedAt !== null)).toBe(true);
    const raceAcceptance =
      raceAccept.status === 200 ? DispatchAcceptance.parse(raceAccept.body) : undefined;
    expect(raceAcceptance === undefined || raceAcceptance.review !== undefined).toBe(true);
    let raceRenewStatus: number | undefined;
    if (raceAcceptance !== undefined) {
      const renew = await world.api(`/api/issues/${issueId}/work-sessions/renew`, {
        method: "POST",
        token: raceAcceptance.review!.supervisorToken,
        body: { sessionId: raceAcceptance.session.id },
      });
      raceRenewStatus = renew.status;
    }
    expect(raceRenewStatus === undefined || [401, 409].includes(raceRenewStatus)).toBe(true);
    const dispatchAfter = await world.api(`/api/issues/${issueId}/dispatches`, {
      cookie: world.cookie,
    });
    expect(dispatchAfter.status).toBe(200);
    const dispatchRow = list(field(dispatchAfter.body, "dispatches")).find(
      (item) => recordOf(item)?.id === dispatchId,
    );
    expect(field(dispatchRow, "state")).toBe("ended");

    // Pending acceptance revalidates the confirmation after a requirements edit.
    const staleIssue = await newReviewIssue(`stale accept ${randomUUID()}`);
    const staleConfirmation = await settleFakePreflight(fake, staleIssue);
    const staleDispatch = await createReviewDispatch(staleIssue, {
      runnerId: fake.runnerId,
      purpose: "review",
      reviewConfirmationId: staleConfirmation.id,
      harness: fake.harnessId,
      model: fake.model,
    });
    expect(staleDispatch.status).toBe(201);
    const staleId = str(field(staleDispatch.body, "id"));
    const edit = await world.api(`/api/issues/${staleIssue}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { title: `stale changed ${randomUUID()}` },
    });
    expect(edit.status).toBe(200);
    const staleAccept = await acceptDispatch(fake.runnerId, staleId, fake.enrollment.credential);
    expect(staleAccept.status).toBe(409);
    expect(str(field(staleAccept.body, "code"))).toBe("review_confirmation_obsolete");
    await expectRefusedReviewSettled(staleIssue, staleId);

    // Expiry: an accepted production attempt whose lease lapses keeps Review
    // and records an expired termination with no report.
    const expiryIssue = await newReviewIssue(`expiry ${randomUUID()}`);
    const expiryConfirmation = await settleFakePreflight(fake, expiryIssue);
    const expiryDispatch = await createReviewDispatch(expiryIssue, {
      runnerId: fake.runnerId,
      purpose: "review",
      reviewConfirmationId: expiryConfirmation.id,
      harness: fake.harnessId,
      model: fake.model,
    });
    expect(expiryDispatch.status).toBe(201);
    const expiryAccept = await acceptDispatch(
      fake.runnerId,
      str(field(expiryDispatch.body, "id")),
      fake.enrollment.credential,
    );
    expect(expiryAccept.status).toBe(200);
    const expiredAcceptance = DispatchAcceptance.parse(expiryAccept.body);
    expect(expiredAcceptance.review?.reviewerToken).toBeTruthy();
    expect(expiredAcceptance.review?.supervisorToken).toBeTruthy();
    expect(expiredAcceptance.review?.context.requirementsTitle).toBe(
      field(await world.issue(expiryIssue), "title"),
    );
    // Redelivery of the same command reconciles the live attempt by fencing
    // the old credentials and minting a fresh pair for the same pinned pair.
    const retriedAccept = await acceptDispatch(
      fake.runnerId,
      str(field(expiryDispatch.body, "id")),
      fake.enrollment.credential,
    );
    if (retriedAccept.status !== 200) {
      throw new Error(
        `retry accept failed: ${retriedAccept.status} ${JSON.stringify(retriedAccept.body)}`,
      );
    }
    const retriedAcceptance = DispatchAcceptance.parse(retriedAccept.body);
    expect(retriedAcceptance.session.id).toBe(expiredAcceptance.session.id);
    expect(retriedAcceptance.review?.supervisorToken).not.toBe(
      expiredAcceptance.review?.supervisorToken,
    );
    const fencedRenew = await world.api(`/api/issues/${expiryIssue}/work-sessions/renew`, {
      method: "POST",
      token: expiredAcceptance.review!.supervisorToken,
      body: { sessionId: expiredAcceptance.session.id },
    });
    expect([401, 409]).toContain(fencedRenew.status);
    await world.database.db
      .update(workSessions)
      .set({ leaseExpiresAt: sql`statement_timestamp() - interval '5 seconds'` })
      .where(eq(workSessions.id, retriedAcceptance.session.id));
    await world.sweepSessions();
    const expiredAttempts = await world.api(`/api/issues/${expiryIssue}/review-attempts`, {
      cookie: world.cookie,
    });
    const expired = ReviewAttemptsResponse.parse(expiredAttempts.body);
    expect(expired[0]).toMatchObject({ state: "expired", terminationReason: "expired" });
    expect(await world.issueStatus(expiryIssue)).toBe("review");
    const expiredRenew = await world.api(`/api/issues/${expiryIssue}/work-sessions/renew`, {
      method: "POST",
      token: retriedAcceptance.review!.supervisorToken,
      body: { sessionId: retriedAcceptance.session.id },
    });
    expect([401, 409]).toContain(expiredRenew.status);

    // Publication races a human exit: either the report commits atomically
    // with completion while the issue still leaves Review, or the human exit
    // wins and the late report is refused with a cancelled attempt.
    const publicationIssue = await newReviewIssue(`publication race ${randomUUID()}`);
    const publicationConfirmation = await settleFakePreflight(fake, publicationIssue);
    const publicationDispatch = await createReviewDispatch(publicationIssue, {
      runnerId: fake.runnerId,
      purpose: "review",
      reviewConfirmationId: publicationConfirmation.id,
      harness: fake.harnessId,
      model: fake.model,
    });
    expect(publicationDispatch.status).toBe(201);
    const publicationAccept = await acceptDispatch(
      fake.runnerId,
      str(field(publicationDispatch.body, "id")),
      fake.enrollment.credential,
    );
    expect(publicationAccept.status).toBe(200);
    const publicationAcceptance = DispatchAcceptance.parse(publicationAccept.body);
    const [reportResponse, publicationPatch] = await Promise.all([
      world.api(`/api/issues/${publicationIssue}/work-sessions/report`, {
        method: "POST",
        token: publicationAcceptance.review!.reviewerToken,
        body: {
          sessionId: publicationAcceptance.session.id,
          recommendation: "request_changes",
          summary: "Production race report",
          limitations: ["Tests not run: inspection mode does not execute repository code."],
          findings: [
            {
              id: "race-finding",
              severity: "major",
              evidence: "Evidence from the pinned comparison.",
              suggestedAction: "Fix the guard.",
              path: "feature.txt",
              line: 1,
            },
          ],
        },
      }),
      world.api(`/api/issues/${publicationIssue}`, {
        method: "PATCH",
        cookie: world.cookie,
        body: { status: "todo" },
      }),
    ]);
    expect(publicationPatch.status).toBe(200);
    expect([201, 409]).toContain(reportResponse.status);
    expect(await world.issueStatus(publicationIssue)).toBe("todo");
    const publicationReports = ReviewReportsResponse.parse(
      (await world.api(`/api/issues/${publicationIssue}/review-reports`, { cookie: world.cookie }))
        .body,
    );
    const publicationAttempts = ReviewAttemptsResponse.parse(
      (await world.api(`/api/issues/${publicationIssue}/review-attempts`, { cookie: world.cookie }))
        .body,
    );
    const publicationConsistent =
      reportResponse.status === 201
        ? publicationReports.length === 1 &&
          publicationAttempts[0]?.reportId === publicationReports[0]?.id
        : publicationReports.length === 0 && publicationAttempts[0]?.state === "cancelled";
    expect(publicationConsistent).toBe(true);

    // A pending Dispatch whose Runner loses its review-capable Harness before
    // acceptance is refused and settled without claiming the issue.
    const capHost = await startFakeHost("capability-host");
    const capabilityIssue = await newReviewIssue(`capability change ${randomUUID()}`);
    const capabilityConfirmation = await settleFakePreflight(capHost, capabilityIssue);
    const capabilityDispatch = await createReviewDispatch(capabilityIssue, {
      runnerId: capHost.runnerId,
      purpose: "review",
      reviewConfirmationId: capabilityConfirmation.id,
      harness: capHost.harnessId,
      model: capHost.model,
    });
    expect(capabilityDispatch.status).toBe(201);
    const catalogUpdate = await world.api(`/api/runners/${capHost.runnerId}/catalog`, {
      method: "PUT",
      token: capHost.enrollment.credential,
      body: reviewCatalog("replacement-harness", "replacement-model"),
    });
    expect(catalogUpdate.status).toBe(200);
    const capabilityAccept = await acceptDispatch(
      capHost.runnerId,
      str(field(capabilityDispatch.body, "id")),
      capHost.enrollment.credential,
    );
    expect(capabilityAccept.status).toBe(409);
    expect(str(field(capabilityAccept.body, "code"))).toBe("harness_unavailable");
    expect(await world.issueStatus(capabilityIssue)).toBe("review");
    await expectRefusedReviewSettled(capabilityIssue, str(field(capabilityDispatch.body, "id")));
    const capabilitySessions = await world.database.db
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(eq(workSessions.issueId, capabilityIssue));
    expect(capabilitySessions).toHaveLength(0);

    // Active redelivery succeeds after an allowed requirements edit (frozen
    // snapshot stays valid), and refuses/settles with zero live tokens if the
    // Runner loses its review harness before redelivery.
    const redeliveryHost = await startFakeHost("redelivery-host");
    const redeliveryIssue = await newReviewIssue(`redelivery ${randomUUID()}`);
    const redeliveryConfirmation = await settleFakePreflight(redeliveryHost, redeliveryIssue);
    const redeliveryDispatch = await createReviewDispatch(redeliveryIssue, {
      runnerId: redeliveryHost.runnerId,
      purpose: "review",
      reviewConfirmationId: redeliveryConfirmation.id,
      harness: redeliveryHost.harnessId,
      model: redeliveryHost.model,
    });
    expect(redeliveryDispatch.status).toBe(201);
    const redeliveryDispatchId = str(field(redeliveryDispatch.body, "id"));
    const firstAccept = await acceptDispatch(
      redeliveryHost.runnerId,
      redeliveryDispatchId,
      redeliveryHost.enrollment.credential,
    );
    expect(firstAccept.status).toBe(200);
    const edited = await world.api(`/api/issues/${redeliveryIssue}`, {
      method: "PATCH",
      cookie: world.cookie,
      body: { title: `redelivery edited ${randomUUID()}` },
    });
    expect(edited.status).toBe(200);
    const retryAfterEdit = await acceptDispatch(
      redeliveryHost.runnerId,
      redeliveryDispatchId,
      redeliveryHost.enrollment.credential,
    );
    expect(retryAfterEdit.status).toBe(200);
    expect(str(field(field(retryAfterEdit.body, "session"), "id"))).toBe(
      str(field(field(firstAccept.body, "session"), "id")),
    );

    const dropCatalog = await world.api(`/api/runners/${redeliveryHost.runnerId}/catalog`, {
      method: "PUT",
      token: redeliveryHost.enrollment.credential,
      body: reviewCatalog("replacement-harness", "replacement-model"),
    });
    expect(dropCatalog.status).toBe(200);
    const retryAfterCatalogDrop = await acceptDispatch(
      redeliveryHost.runnerId,
      redeliveryDispatchId,
      redeliveryHost.enrollment.credential,
    );
    expect(retryAfterCatalogDrop.status).toBe(409);
    expect(str(field(retryAfterCatalogDrop.body, "code"))).toBe("harness_unavailable");
    await expectRefusedReviewSettled(redeliveryIssue, redeliveryDispatchId, { active: true });
    const liveTokensAfterRefusal = (
      await world.database.db
        .select({ revokedAt: dispatchTokens.revokedAt })
        .from(dispatchTokens)
        .where(eq(dispatchTokens.dispatchId, redeliveryDispatchId))
    ).filter((row) => row.revokedAt === null);
    expect(liveTokensAfterRefusal).toHaveLength(0);
    const cancelCommandsAfterRefusal = (
      await world.database.db
        .select({ kind: runnerCommands.kind })
        .from(runnerCommands)
        .where(eq(runnerCommands.dispatchId, redeliveryDispatchId))
    ).filter((row) => row.kind === "cancel");
    expect(cancelCommandsAfterRefusal).toHaveLength(1);
    const sessionsAfterRefusal = await world.database.db
      .select({ status: workSessions.status })
      .from(workSessions)
      .where(eq(workSessions.issueId, redeliveryIssue));
    expect(sessionsAfterRefusal.map((row) => row.status)).toEqual(["released"]);

    // GET preflight eligibility ignores an expired pending dispatch just like POST.
    const preflightHost = await startFakeHost("preflight-expiry-host");
    const preflightExpiryIssue = await newReviewIssue(`preflight expiry ${randomUUID()}`);
    const preflightExpiryConfirmation = await settleFakePreflight(
      preflightHost,
      preflightExpiryIssue,
    );
    const expiredPendingDispatch = await createReviewDispatch(preflightExpiryIssue, {
      runnerId: preflightHost.runnerId,
      purpose: "review",
      reviewConfirmationId: preflightExpiryConfirmation.id,
      harness: preflightHost.harnessId,
      model: preflightHost.model,
    });
    expect(expiredPendingDispatch.status).toBe(201);
    const expiredPendingId = str(field(expiredPendingDispatch.body, "id"));
    await world.database.sql`
      update runner_commands
      set created_at = statement_timestamp() - interval '2 hours',
          expires_at = statement_timestamp() - interval '1 minute'
      where dispatch_id = ${expiredPendingId} and kind = 'dispatch'
    `;
    const preflightRead = await world.api(`/api/issues/${preflightExpiryIssue}/review-preflight`, {
      cookie: world.cookie,
    });
    expect(preflightRead.status).toBe(200);
    expect(field(field(preflightRead.body, "eligibility"), "eligible")).toBe(true);

    // Pending acceptance after host revocation is refused before any claim.
    const authHost = await startFakeHost("auth-loss-host");
    const authIssue = await newReviewIssue(`auth loss ${randomUUID()}`);
    const authConfirmation = await settleFakePreflight(authHost, authIssue);
    const authDispatch = await createReviewDispatch(authIssue, {
      runnerId: authHost.runnerId,
      purpose: "review",
      reviewConfirmationId: authConfirmation.id,
      harness: authHost.harnessId,
      model: authHost.model,
    });
    expect(authDispatch.status).toBe(201);
    const authRevoked = await world.api(`/api/runner-hosts/${authHost.enrollment.hostId}/revoke`, {
      method: "POST",
      cookie: world.cookie,
    });
    expect(authRevoked.status).toBe(200);
    const authAccept = await acceptDispatch(
      authHost.runnerId,
      str(field(authDispatch.body, "id")),
      authHost.enrollment.credential,
    );
    expect([401, 409]).toContain(authAccept.status);
    expect(await world.issueStatus(authIssue)).toBe("review");
    const authSessions = await world.database.db
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(eq(workSessions.issueId, authIssue));
    expect(authSessions).toHaveLength(0);

    // Access loss: revoking the Runner host interrupts the live accepted
    // attempt, cancels it without moving the issue, and fences its credentials.
    const accessIssue = await newReviewIssue(`access loss ${randomUUID()}`);
    const accessConfirmation = await settleFakePreflight(fake, accessIssue);
    const accessDispatch = await createReviewDispatch(accessIssue, {
      runnerId: fake.runnerId,
      purpose: "review",
      reviewConfirmationId: accessConfirmation.id,
      harness: fake.harnessId,
      model: fake.model,
    });
    expect(accessDispatch.status).toBe(201);
    const accessAccept = await acceptDispatch(
      fake.runnerId,
      str(field(accessDispatch.body, "id")),
      fake.enrollment.credential,
    );
    expect(accessAccept.status).toBe(200);
    const revoked = await world.api(`/api/runner-hosts/${fake.enrollment.hostId}/revoke`, {
      method: "POST",
      cookie: world.cookie,
    });
    expect(revoked.status).toBe(200);
    expect(await world.issueStatus(accessIssue)).toBe("review");
    const accessAttempts = await world.api(`/api/issues/${accessIssue}/review-attempts`, {
      cookie: world.cookie,
    });
    const cancelled = ReviewAttemptsResponse.parse(accessAttempts.body);
    expect(cancelled[0]).toMatchObject({ state: "cancelled", terminationReason: "cancelled" });
    const cancelledRenew = await world.api(`/api/issues/${accessIssue}/work-sessions/renew`, {
      method: "POST",
      token: DispatchAcceptance.parse(accessAccept.body).review!.supervisorToken,
      body: { sessionId: DispatchAcceptance.parse(accessAccept.body).session.id },
    });
    expect([401, 409]).toContain(cancelledRenew.status);
  });

  it("settles a locally refused pending review dispatch idempotently without a live session", async () => {
    const fake = await startFakeHost("refusal-host");
    const issueId = await newReviewIssue(`refusal ${randomUUID()}`);
    const confirmation = await settleFakePreflight(fake, issueId);
    const created = await createReviewDispatch(issueId, {
      runnerId: fake.runnerId,
      purpose: "review",
      reviewConfirmationId: confirmation.id,
      harness: fake.harnessId,
      model: fake.model,
    });
    expect(created.status).toBe(201);
    const dispatchId = str(field(created.body, "id"));
    const dispatchAttemptId = str(field(created.body, "dispatchAttemptId"));
    const trace = createTrace(await observeDispatchTrace(recordOf(created.body) ?? {}));
    const refusal = await world.api(
      `/api/runners/${fake.runnerId}/dispatches/${dispatchId}/refuse`,
      {
        method: "POST",
        token: fake.enrollment.credential,
        body: { dispatchAttemptId, reason: "review_target_unavailable" },
      },
    );
    expect(refusal.status).toBe(200);
    expect(field(refusal.body, "state")).toBe("ended");
    expect(field(refusal.body, "acceptedAt")).toBeNull();
    expect(field(refusal.body, "workSessionId")).toBeNull();
    trace.step("refuse_pending", await observeDispatchTrace(recordOf(refusal.body) ?? {}));
    await expect(trace).toConformTo("spec/runner_dispatch.spock", {
      model: "safe",
      requireAllFields: true,
    });
    const replay = await world.api(
      `/api/runners/${fake.runnerId}/dispatches/${dispatchId}/refuse`,
      {
        method: "POST",
        token: fake.enrollment.credential,
        body: { dispatchAttemptId, reason: "review_target_unavailable" },
      },
    );
    expect(replay.status).toBe(200);
    expect(field(replay.body, "state")).toBe("ended");
    const sessions = await world.database.db
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(eq(workSessions.issueId, issueId));
    expect(sessions).toHaveLength(0);
    const tokens = await world.database.db
      .select({ id: dispatchTokens.id })
      .from(dispatchTokens)
      .where(eq(dispatchTokens.dispatchId, dispatchId));
    expect(tokens).toHaveLength(0);
    const attempts = ReviewAttemptsResponse.parse(
      (await world.api(`/api/issues/${issueId}/review-attempts`, { cookie: world.cookie })).body,
    );
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      dispatchId,
      state: "failed",
      terminationReason: "failed",
      workSessionId: null,
      acceptedAt: null,
    });
    expect(attempts[0]?.endedAt).not.toBeNull();
    const unauthorized = await world.api(
      `/api/runners/${runner.runnerId}/dispatches/${dispatchId}/refuse`,
      {
        method: "POST",
        token: fake.enrollment.credential,
        body: { dispatchAttemptId, reason: "review_target_unavailable" },
      },
    );
    expect(unauthorized.status).toBe(404);
    const lateAccept = await acceptDispatch(fake.runnerId, dispatchId, fake.enrollment.credential);
    expect(lateAccept.status).toBe(409);
    expect(await world.issueStatus(issueId)).toBe("review");
  });

  it("refuses and settles a review dispatch before claim when pinned objects disappear after preflight", async () => {
    const lossCheckout = await world.checkout("review-lost-objects");
    const lossBase = headCommit(lossCheckout);
    const lossHead = await world.commit(lossCheckout, "lost.txt", "content to inspect\n");
    const lossEnrollment = await world.enroll("review-loss-host");
    const lossRunner = await world.startRunner({
      checkout: lossCheckout,
      enrollment: lossEnrollment,
      name: "review-loss-runner",
      concurrency: 1,
      harness: "review-stub",
      harnesses: reviewHarnesses(),
    });
    await waitForReviewRunner(lossRunner.runnerId);
    const issueId = await newReviewIssue(`object loss ${randomUUID()}`);
    const confirmation = await previewAndConfirm(issueId, lossRunner.runnerId, lossBase, lossHead);
    const objectPath = join(
      lossCheckout.repo,
      ".git",
      "objects",
      lossHead.slice(0, 2),
      lossHead.slice(2),
    );
    expect(existsSync(objectPath)).toBe(true);
    await rm(objectPath);
    expect(existsSync(objectPath)).toBe(false);
    const markerBefore = (await lossRunner.markerEvents()).length;
    const created = await createReviewDispatch(issueId, {
      runnerId: lossRunner.runnerId,
      purpose: "review",
      reviewConfirmationId: confirmation.id,
      harness: "review-stub",
      model: reviewModel,
      mode: "inspect",
    });
    expect(created.status).toBe(201);
    const dispatchId = str(field(created.body, "id"));
    const attempts = await until(async () => {
      const response = await world.api(`/api/issues/${issueId}/review-attempts`, {
        cookie: world.cookie,
      });
      if (response.status !== 200) return undefined;
      const parsed = ReviewAttemptsResponse.parse(response.body);
      const attempt = parsed.find((item) => item.dispatchId === dispatchId);
      return attempt?.state === "failed" ? parsed : undefined;
    }, 30_000);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      dispatchId,
      state: "failed",
      terminationReason: "failed",
      workSessionId: null,
      acceptedAt: null,
    });
    expect(attempts[0]?.endedAt).not.toBeNull();
    const dispatches = await world.api(`/api/issues/${issueId}/dispatches`, {
      cookie: world.cookie,
    });
    const dispatch = list(field(dispatches.body, "dispatches")).find(
      (item) => recordOf(item)?.id === dispatchId,
    );
    expect(dispatch).toMatchObject({ state: "ended", acceptedAt: null, workSessionId: null });
    expect(
      await world.database.db
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(eq(workSessions.issueId, issueId)),
    ).toHaveLength(0);
    expect(await lossRunner.markerEvents()).toHaveLength(markerBefore);
    expect(lossRunner.output).toMatch(/Refused review dispatch .* before claim/);
    expect(await world.issueStatus(issueId)).toBe("review");
    // The command was acknowledged after durable settlement and is never retried.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(lossRunner.output.match(/Refused review dispatch/g) ?? []).toHaveLength(1);
    const after = ReviewAttemptsResponse.parse(
      (await world.api(`/api/issues/${issueId}/review-attempts`, { cookie: world.cookie })).body,
    );
    expect(after).toHaveLength(1);
  });
});
